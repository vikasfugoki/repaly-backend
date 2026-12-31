import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';
import {
  type StoredArticle,
  WhatsappAiAgentRepositoryService,
} from '@database/dynamodb/repository-services/whatsapp.ai.agent.service';
import { WhatsappBusinessAccountRepositoryService } from '@database/dynamodb/repository-services/whatsapp.business.account.service';
import { WhatsappConversationRepositoryService } from '@database/dynamodb/repository-services/whatsapp.conversation.service';
import { WhatsappShopifyConnectionRepositoryService } from '@database/dynamodb/repository-services/whatsapp.shopify.connection.service';
import { EnvironmentService } from '../../utils/environment/environment.service';
import { listAiReplyFields, type StoredAiReply } from '../whatsapp-ai-reply';
import {
  type AgentConfig,
  extrasOf,
  LIMITS,
  newAgent,
  parseAgent,
  parseArticle,
  parseCatalog,
  parseExtras,
  PRODUCT_FIELDS,
  parseTestChat,
  SKILL_PRESETS,
} from './agent-config';
import { ORDER_FIELDS, parseOrders, shownOrders } from './agent-orders';
import { shownTurn } from './agent-turns';

/**
 * The Lambda that answers customers (whatsapp_agent). It also answers the test chat,
 * with the same steps and nothing sent or saved, so a test is the real thing.
 */
const AGENT_FUNCTION = 'whatsapp_agent';
/** whatsapp_agent's private bucket (CATALOG_BUCKET there): uploaded product files go here. */
const AGENT_BUCKET = 'wa-agent-media-225989378089';
const MAX_PRODUCT_FILE = 10 * 1024 * 1024;

/** An uploaded file, as the controller's FileInterceptor gives it. */
export interface UploadedProductFile {
  originalname: string;
  size: number;
  buffer: Buffer;
}

/** What the test chat returns: see pipeline/try_out.py in whatsapp_agent. */
interface TestAnswer {
  reply: string;
  /** text | carousel | cta_url, or none when it would not write a reply. */
  kind: string;
  /** The product cards it would send with the reply. */
  cards: Record<string, unknown>[];
  /** The same products, as text (what the page showed so far). */
  products: string[];
  /** The orders it looked up, as the AI got them. */
  orders: string[];
  /** The tools it used on the way, in order (what the page showed so far). */
  did: Record<string, unknown>[];
  /** Why it answered this way: [{step, text}]. */
  steps: { step: string; text: string }[];
  /** Whether it would give the chat to a person, and why. */
  hand_over: { needed: boolean; reason: string };
  /** Whether a real message would get this reply now; never stops the test. */
  would_reply: { ok: boolean; reason: string; checks: unknown[] };
  /** The labels it picked: {"Topic": "Price", ...}. */
  labels: Record<string, string>;
  /** What the guardrails did with the reply. */
  guardrails: { status: string; problems: string[] };
  mode: string;
}

/** The saved item without its keys and dates. */
const configOf = ({
  name,
  instructions,
  skills,
  actions,
}: AgentConfig): AgentConfig => ({ name, instructions, skills, actions });

/** The columns the page picked and the currency of an upload, checked before anything is kept. */
interface UploadOptions {
  file_name: string;
  columns?: Record<string, string>;
  currency?: string;
}

function uploadOptions(
  body: { columns?: unknown; currency?: unknown; file_name?: unknown },
  fallbackName: string,
  fields: readonly string[] = PRODUCT_FIELDS,
  kind = 'a product',
): UploadOptions {
  let columns: Record<string, string> | undefined;
  if (body.columns !== undefined && body.columns !== '') {
    // A form upload sends it as JSON text.
    let given: unknown = body.columns;
    if (typeof given === 'string') {
      try {
        given = JSON.parse(given);
      } catch {
        throw new BadRequestException('columns must be {"field": "column"}.');
      }
    }
    if (!given || typeof given !== 'object' || Array.isArray(given)) {
      throw new BadRequestException('columns must be {"field": "column"}.');
    }
    columns = {};
    for (const [field, column] of Object.entries(given)) {
      if (!fields.includes(field)) {
        throw new BadRequestException(
          `${field} is not ${kind} field (${fields.join(', ')}).`,
        );
      }
      if (typeof column !== 'string' || !column.trim()) {
        throw new BadRequestException(`The column for ${field} needs a name.`);
      }
      columns[field] = column;
    }
  }
  const currency =
    body.currency === undefined || body.currency === ''
      ? undefined
      : String(body.currency as string).toUpperCase();
  if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) {
    throw new BadRequestException('The currency must be a code like INR.');
  }
  return {
    file_name:
      typeof body.file_name === 'string' && body.file_name.trim()
        ? body.file_name.slice(0, 200)
        : fallbackName,
    columns,
    currency,
  };
}

/** Where the backend keeps an uploaded product file; whatsapp_agent only reads files here. */
const uploadKey = (accountId: string, uploadId: string) =>
  `catalog/${accountId}/uploads/${uploadId}`;
/** The same for an uploaded order file (whatsapp_agent's orders/admin.py reads only these). */
const orderUploadKey = (accountId: string, uploadId: string) =>
  `catalog/${accountId}/orders/uploads/${uploadId}`;
const UPLOAD_ID = /^[0-9a-f-]{36}\.(csv|xlsx)$/;

const shownArticle = (article: Omit<StoredArticle, 'text'>) => ({
  id: article.article_id,
  title: article.title,
  chars: article.chars,
  updated_at: article.updated_at,
});

/**
 * The AI agent that answers customers of a WhatsApp number: how it talks, what
 * it knows, its skills and what it may do. Whether it is on, and the short
 * business details, stay in the `ai_reply` settings of the number.
 */
@Injectable()
export class WhatsappAiAgentService {
  private readonly lambda: LambdaClient;
  private readonly s3: S3Client;

  constructor(
    private readonly agentRepository: WhatsappAiAgentRepositoryService,
    private readonly conversationRepository: WhatsappConversationRepositoryService,
    private readonly accountRepository: WhatsappBusinessAccountRepositoryService,
    private readonly shopifyRepository: WhatsappShopifyConnectionRepositoryService,
    environmentService: EnvironmentService,
  ) {
    const aws = {
      region: environmentService.getEnvVariable('AWS_REGION'),
      credentials: {
        accessKeyId: environmentService.getEnvVariable('AWS_ACCESS_ID'),
        secretAccessKey: environmentService.getEnvVariable('AWS_SECRET_KEY'),
      },
    };
    this.lambda = new LambdaClient(aws);
    this.s3 = new S3Client(aws);
  }

  async get(accountId: string) {
    const [settings, agent, articles, store] = await Promise.all([
      this.aiReplyOf(accountId),
      this.agentRepository.getAgent(accountId),
      this.agentRepository.listArticles(accountId),
      this.shopifyRepository.getConnection(accountId),
    ]);
    const { extras, defaults } = extrasOf(
      agent as Record<string, unknown> | undefined,
    );
    return {
      success: true,
      enabled: settings.enabled === true,
      /** False: what is shown are the defaults, and the chatbot runs without an agent. */
      saved: agent !== undefined,
      /** What the page edits, then what it only shows for now (PUT keeps those as they are). */
      agent: { ...(agent ? configOf(agent) : newAgent()), ...extras },
      /** Where order status is looked up (the Orders tab); secret values left out. */
      orders: shownOrders(
        (agent as Record<string, unknown> | undefined)?.orders,
      ),
      /** The settings of `agent` that are not saved, so the agent uses its defaults. */
      defaults,
      updated_at: agent?.updated_at ?? null,
      articles: articles
        .sort((a, b) => a.title.localeCompare(b.title))
        .map(shownArticle),
      has_business_details: hasDetails(settings),
      has_store: Boolean(store) && store?.token_status !== 'expired',
      skill_presets: SKILL_PRESETS,
      limits: LIMITS,
    };
  }

  /** Saves the agent, whether the AI answers at all, or both. */
  async save(
    accountId: string,
    body: { agent?: unknown; enabled?: unknown; confirm_everyone?: unknown },
  ) {
    const { agent, enabled } = body ?? {};
    if (agent === undefined && enabled === undefined) {
      throw new BadRequestException('Send agent, enabled or both.');
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false.');
    }
    const settings = await this.aiReplyOf(accountId);
    const config = agent === undefined ? undefined : parseAgent(agent);
    const extras = agent === undefined ? {} : parseExtras(agent);
    if (extras.reply_mode === 'everyone') {
      const saved = extrasOf(
        (await this.agentRepository.getAgent(accountId)) as
          | Record<string, unknown>
          | undefined,
      ).extras.reply_mode;
      if (saved !== 'everyone' && body.confirm_everyone !== true) {
        throw new BadRequestException(
          'The AI would answer every customer of this number. Send confirm_everyone: true to do that.',
        );
      }
    }

    if (enabled && !hasDetails(settings)) {
      const known = config ?? (await this.agentRepository.getAgent(accountId));
      const articles = await this.agentRepository.listArticles(accountId);
      if (!articles.length && !known?.instructions && !known?.skills.length) {
        throw new BadRequestException(
          'Add business details or an article before turning on the AI.',
        );
      }
    }

    if (config) {
      await this.agentRepository.updateAgent(accountId, {
        ...config,
        ...extras,
        updated_at: new Date().toISOString(),
      });
    }
    if (enabled !== undefined && enabled !== settings.enabled) {
      const saved = await this.accountRepository.setAiReply(accountId, {
        ...settings,
        enabled,
        updated_time: new Date().toISOString(),
      });
      if (!saved) throw notConnected();
    }
    return this.get(accountId);
  }

  // ---- what it knows --------------------------------------------------------

  async getArticle(accountId: string, articleId: string) {
    const article = await this.agentRepository.getArticle(accountId, articleId);
    if (!article) throw new NotFoundException('No such article');
    return {
      success: true,
      article: { ...shownArticle(article), text: article.text },
    };
  }

  /** Adds an article, or replaces the one with this id. */
  async saveArticle(accountId: string, body: unknown, articleId?: string) {
    const { title, text } = parseArticle(body);
    await this.aiReplyOf(accountId);
    const articles = await this.agentRepository.listArticles(accountId);
    if (articleId && !articles.some((a) => a.article_id === articleId)) {
      throw new NotFoundException('No such article');
    }

    const others = articles.filter((a) => a.article_id !== articleId);
    if (others.length >= LIMITS.articles) {
      throw new BadRequestException(
        `You can have at most ${LIMITS.articles} articles.`,
      );
    }
    // The AI picks an article by its title.
    if (others.some((a) => a.title.toLowerCase() === title.toLowerCase())) {
      throw new BadRequestException(`There is already an article "${title}".`);
    }
    const total = others.reduce((sum, a) => sum + a.chars, text.length);
    if (total > LIMITS.allArticles) {
      throw new BadRequestException(
        `All articles together can have at most ${LIMITS.allArticles.toLocaleString('en-IN')} characters.`,
      );
    }

    const article: StoredArticle = {
      article_id: articleId ?? randomUUID(),
      title,
      text,
      chars: text.length,
      updated_at: new Date().toISOString(),
    };
    await this.agentRepository.putArticle(accountId, article);
    return { success: true, article: { ...shownArticle(article), text } };
  }

  async deleteArticle(accountId: string, articleId: string) {
    if (!(await this.agentRepository.deleteArticle(accountId, articleId))) {
      throw new NotFoundException('No such article');
    }
    return { success: true };
  }

  // ---- trying it out --------------------------------------------------------

  /** Answers a pretend chat. Nothing is saved or sent on WhatsApp. `agent` is what is on the screen, saved or not. */
  /**
   * Answers a test chat with the settings on the screen: blank, or in a customer's
   * real chat on this number (the agent only finds chats of this number).
   */
  async test(
    accountId: string,
    body: {
      messages?: unknown;
      agent?: unknown;
      customer_phone?: unknown;
      mode?: unknown;
      orders?: unknown;
    },
  ) {
    const chat = parseTestChat(body);
    const agent = body.agent === undefined ? undefined : parseAgent(body.agent);
    const orders =
      body.orders === undefined
        ? undefined
        : await this.ordersDraft(accountId, body.orders);

    const answer = await this.askAgent<Partial<TestAnswer>>({
      source: 'agent_test',
      account_id: accountId,
      ...chat,
      agent,
      orders,
    });
    // A deployed Lambda from before test chats takes this for an empty queue.
    if (typeof answer.reply !== 'string') {
      throw new BadGatewayException('Test chats are not available yet.');
    }
    return {
      success: true,
      reply: answer.reply,
      kind: answer.kind ?? (answer.reply ? 'text' : 'none'),
      cards: answer.cards ?? [],
      products: answer.products ?? [],
      orders: answer.orders ?? [],
      did: answer.did ?? [],
      steps: answer.steps ?? [],
      hand_over: answer.hand_over ?? { needed: false, reason: '' },
      would_reply: answer.would_reply ?? { ok: true, reason: '', checks: [] },
      labels: answer.labels ?? {},
      guardrails: answer.guardrails ?? { status: '', problems: [] },
      mode: answer.mode ?? chat.mode ?? 'blank',
    };
  }

  // ---- products ---------------------------------------------------------------

  /** Saves where products come from and how they are shown (the Products tab). */
  async saveCatalog(accountId: string, body: { catalog?: unknown }) {
    const catalog = parseCatalog(body?.catalog);
    await this.aiReplyOf(accountId);
    await this.agentRepository.updateAgent(accountId, {
      catalog,
      updated_at: new Date().toISOString(),
    });
    return this.catalogStatus(accountId, {});
  }

  /**
   * Is the product source working: how many products, how old, examples, the error.
   * `catalog` = the setting on the screen, to check it before saving.
   */
  async catalogStatus(accountId: string, body: { catalog?: unknown }) {
    const catalog =
      body?.catalog === undefined ? undefined : parseCatalog(body.catalog);
    const status = await this.askAgent<Record<string, unknown>>({
      source: 'catalog',
      action: 'status',
      account_id: accountId,
      catalog,
    });
    return { success: true, ...status };
  }

  /** What the agent would find for a product code, or for words (and a price range). */
  async tryCatalog(
    accountId: string,
    body: {
      code?: unknown;
      words?: unknown;
      price_min?: unknown;
      price_max?: unknown;
      catalog?: unknown;
    },
  ) {
    const text = (value: unknown, max: number) =>
      typeof value === 'string' ? value.trim().slice(0, max) : '';
    const code = text(body?.code, 60);
    const words = text(body?.words, 200);
    if (!code && !words) {
      throw new BadRequestException('Type a product code or some words.');
    }
    const price = (value: unknown, label: string) => {
      if (value === undefined || value === null || value === '') return 0;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        throw new BadRequestException(`${label} must be a price.`);
      }
      return Math.round(n);
    };
    const found = await this.askAgent<Record<string, unknown>>({
      source: 'catalog',
      action: 'try',
      account_id: accountId,
      code,
      words,
      price_min: price(body?.price_min, 'price_min'),
      price_max: price(body?.price_max, 'price_max'),
      catalog:
        body?.catalog === undefined ? undefined : parseCatalog(body.catalog),
    });
    return { success: true, ...found };
  }

  /**
   * Step 1 of a product file: keeps the file and shows how it would be read
   * (columns, counts, examples). Nothing is used until it is imported.
   */
  async uploadProducts(
    accountId: string,
    file: UploadedProductFile | undefined,
    body: { columns?: unknown; currency?: unknown },
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Choose a .csv or .xlsx file.');
    }
    const ext = /\.(csv|xlsx)$/i
      .exec(file.originalname ?? '')?.[1]
      ?.toLowerCase();
    if (!ext) throw new BadRequestException('The file must be .csv or .xlsx.');
    if (file.size > MAX_PRODUCT_FILE) {
      throw new BadRequestException('The file is larger than 10 MB.');
    }
    const options = uploadOptions(
      { ...body, file_name: file.originalname },
      'products',
    );
    await this.aiReplyOf(accountId);
    const upload_id = `${randomUUID()}.${ext}`;
    await this.s3.send(
      new PutObjectCommand({
        Bucket: AGENT_BUCKET,
        Key: uploadKey(accountId, upload_id),
        Body: file.buffer,
        ServerSideEncryption: 'AES256',
      }),
    );
    const preview = await this.readUpload(accountId, upload_id, options);
    return { success: true, upload_id, ...preview };
  }

  /**
   * Step 2: reads the kept file again (with the columns the page picked) and makes it
   * this number's uploaded product list. use_it: also switch the product list to it.
   */
  async importProducts(
    accountId: string,
    body: {
      upload_id?: unknown;
      columns?: unknown;
      currency?: unknown;
      file_name?: unknown;
      use_it?: unknown;
    },
  ) {
    const uploadId = typeof body?.upload_id === 'string' ? body.upload_id : '';
    if (!UPLOAD_ID.test(uploadId)) {
      throw new BadRequestException('upload_id must come from the upload.');
    }
    const result = await this.readUpload(
      accountId,
      uploadId,
      uploadOptions(body, uploadId),
      true,
    );
    if (result.saved === true && body.use_it === true) {
      const saved = (await this.agentRepository.getAgent(accountId)) as
        | Record<string, unknown>
        | undefined;
      const catalog = parseCatalog({
        ...((saved?.catalog as Record<string, unknown> | undefined) ?? {}),
        list: { type: 'upload' },
      });
      await this.agentRepository.updateAgent(accountId, {
        catalog,
        updated_at: new Date().toISOString(),
      });
    }
    return { success: true, upload_id: uploadId, ...result };
  }

  private async readUpload(
    accountId: string,
    uploadId: string,
    options: UploadOptions,
    save = false,
  ) {
    return this.askAgent<Record<string, unknown>>({
      source: 'catalog',
      action: 'import',
      account_id: accountId,
      key: uploadKey(accountId, uploadId),
      ...options,
      save,
    });
  }

  // ---- orders -----------------------------------------------------------------

  /** The saved orders setting (with its secret values). */
  private async savedOrders(accountId: string): Promise<unknown> {
    const saved = (await this.agentRepository.getAgent(accountId)) as
      | Record<string, unknown>
      | undefined;
    return saved?.orders;
  }

  /** The setting on the screen, with the saved secret values the page does not have. */
  private async ordersDraft(accountId: string, value: unknown) {
    return parseOrders(value, await this.savedOrders(accountId));
  }

  /** Saves where order status is looked up (the Orders tab). */
  async saveOrders(accountId: string, body: { orders?: unknown }) {
    await this.aiReplyOf(accountId);
    const orders = await this.ordersDraft(accountId, body?.orders);
    await this.agentRepository.updateAgent(accountId, {
      orders,
      updated_at: new Date().toISOString(),
    });
    const status = await this.ordersStatus(accountId, {});
    return { ...status, orders: shownOrders(orders) };
  }

  /** Is the order source working: how many orders, how old, examples, the error. */
  async ordersStatus(accountId: string, body: { orders?: unknown }) {
    const orders =
      body?.orders === undefined
        ? undefined
        : await this.ordersDraft(accountId, body.orders);
    const status = await this.askAgent<Record<string, unknown>>({
      source: 'orders',
      action: 'status',
      account_id: accountId,
      orders,
    });
    return { success: true, ...status };
  }

  /**
   * What the agent would know for an order number, a customer's number, or (for
   * ShipPrime) an AWB.
   */
  async tryOrders(
    accountId: string,
    body: {
      number?: unknown;
      phone?: unknown;
      awb?: unknown;
      orders?: unknown;
    },
  ) {
    const number =
      typeof body?.number === 'string' ? body.number.trim().slice(0, 40) : '';
    const phone = String((body?.phone as string | undefined) ?? '').replace(
      /\D/g,
      '',
    );
    const awb =
      typeof body?.awb === 'string'
        ? body.awb.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
        : '';
    if (!number && !phone && !awb) {
      throw new BadRequestException(
        'Type an order number, a customer’s phone number or an AWB.',
      );
    }
    if (phone && (phone.length < 8 || phone.length > 15)) {
      throw new BadRequestException(
        'The customer’s number must have its country code, like 919876543210.',
      );
    }
    if (awb.length > 30) {
      throw new BadRequestException(
        'An AWB has at most 30 letters and digits.',
      );
    }
    const orders =
      body?.orders === undefined
        ? undefined
        : await this.ordersDraft(accountId, body.orders);
    if (awb) {
      const type = (
        (orders ?? (await this.savedOrders(accountId))) as
          | { source?: { type?: string } }
          | undefined
      )?.source?.type;
      if (type !== 'shipprime') {
        throw new BadRequestException(
          'Looking up by AWB works only with ShipPrime as the order source.',
        );
      }
    }
    const found = await this.askAgent<Record<string, unknown>>({
      source: 'orders',
      action: 'try',
      account_id: accountId,
      number,
      phone,
      ...(awb && { awb }),
      orders,
    });
    return { success: true, ...found };
  }

  /** Step 1 of an order file: keeps it and shows how it would be read. Nothing is used yet. */
  async uploadOrders(
    accountId: string,
    file: UploadedProductFile | undefined,
    body: { columns?: unknown },
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Choose a .csv or .xlsx file.');
    }
    const ext = /\.(csv|xlsx)$/i
      .exec(file.originalname ?? '')?.[1]
      ?.toLowerCase();
    if (!ext) throw new BadRequestException('The file must be .csv or .xlsx.');
    if (file.size > MAX_PRODUCT_FILE) {
      throw new BadRequestException('The file is larger than 10 MB.');
    }
    const options = uploadOptions(
      { columns: body?.columns, file_name: file.originalname },
      'orders',
      ORDER_FIELDS,
      'an order',
    );
    await this.aiReplyOf(accountId);
    const upload_id = `${randomUUID()}.${ext}`;
    await this.s3.send(
      new PutObjectCommand({
        Bucket: AGENT_BUCKET,
        Key: orderUploadKey(accountId, upload_id),
        Body: file.buffer,
        ServerSideEncryption: 'AES256',
      }),
    );
    const preview = await this.readOrderUpload(accountId, upload_id, options);
    return { success: true, upload_id, ...preview };
  }

  /**
   * Step 2: reads the kept order file again (with the columns the page picked) and makes
   * it this number's uploaded order list. use_it: also switch the order source to it.
   */
  async importOrders(
    accountId: string,
    body: {
      upload_id?: unknown;
      columns?: unknown;
      file_name?: unknown;
      use_it?: unknown;
    },
  ) {
    const uploadId = typeof body?.upload_id === 'string' ? body.upload_id : '';
    if (!UPLOAD_ID.test(uploadId)) {
      throw new BadRequestException('upload_id must come from the upload.');
    }
    const options = uploadOptions(body, uploadId, ORDER_FIELDS, 'an order');
    const result = await this.readOrderUpload(
      accountId,
      uploadId,
      options,
      true,
    );
    if (result.saved === true && body.use_it === true) {
      await this.agentRepository.updateAgent(accountId, {
        orders: parseOrders({ source: { type: 'upload' } }),
        updated_at: new Date().toISOString(),
      });
    }
    return { success: true, upload_id: uploadId, ...result };
  }

  private async readOrderUpload(
    accountId: string,
    uploadId: string,
    options: UploadOptions,
    save = false,
  ) {
    return this.askAgent<Record<string, unknown>>({
      source: 'orders',
      action: 'import',
      account_id: accountId,
      key: orderUploadKey(accountId, uploadId),
      file_name: options.file_name,
      columns: options.columns,
      save,
    });
  }

  /** Calls whatsapp_agent directly and returns its answer; its {error} is the user's message. */
  private async askAgent<T>(payload: Record<string, unknown>): Promise<T> {
    const response = await this.lambda.send(
      new InvokeCommand({
        FunctionName: AGENT_FUNCTION,
        Payload: JSON.stringify(payload),
      }),
    );
    const answer = JSON.parse(
      response.Payload?.transformToString() || '{}',
    ) as T & { error?: string };
    if (response.FunctionError) {
      console.error(`whatsapp_agent ${String(payload.source)} failed:`, answer);
      throw new BadGatewayException(
        'The AI could not answer just now. Please try again.',
      );
    }
    if (answer.error) throw new BadRequestException(answer.error);
    return answer;
  }

  // ---- what it left for the team --------------------------------------------

  /**
   * Why it answered as it did in one real chat: its turns, newest first, a page at a
   * time. next_before: pass it as `before` for the next page (null: no more).
   */
  async listTurns(
    accountId: string,
    customerPhone: string,
    query: { limit?: unknown; before?: unknown } = {},
  ) {
    const customer = String(customerPhone ?? '').replace(/\D/g, '');
    if (customer.length < 8 || customer.length > 15) {
      throw new BadRequestException(
        'The customer’s number must have its country code, like 919876543210.',
      );
    }
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new BadRequestException('limit must be 1 to 50.');
    }
    const before =
      query.before === undefined ? undefined : Number(query.before);
    if (before !== undefined && (!Number.isInteger(before) || before <= 0)) {
      throw new BadRequestException(
        'before must be a turn time from this list.',
      );
    }
    const rows = await this.agentRepository.listTurns(
      accountId,
      customer,
      limit,
      before,
    );
    const turns = rows.map(shownTurn);
    return {
      success: true,
      turns,
      next_before: turns.length === limit ? (turns.at(-1)?.at ?? null) : null,
    };
  }

  /** The chats it gave to a person, newest first, then those it only saved details in. */
  async listChats(accountId: string) {
    const [chats, agent] = await Promise.all([
      this.conversationRepository.listAgentChats(accountId),
      this.agentRepository.getAgent(accountId),
    ]);
    const labels = new Map(
      agent?.actions.save_details.fields.map((f) => [f.key, f.label]),
    );
    const now = Date.now() / 1000;
    return {
      success: true,
      chats: chats
        .map((chat) => ({
          customer_phone: chat.customer_phone,
          name: chat.contact_name ?? chat.profile_name ?? null,
          last_message_at: chat.last_message_at ?? null,
          /** The AI is quiet in this chat and a person should answer. */
          waiting: (chat.ai_paused_until ?? 0) > now,
          paused_until: chat.ai_paused_until ?? null,
          hand_over: chat.ai_handover ?? null,
          details: Object.entries(chat.ai_details ?? {}).map(
            ([key, value]) => ({ key, label: labels.get(key) ?? key, value }),
          ),
        }))
        .sort(
          (a, b) =>
            Number(b.waiting) - Number(a.waiting) ||
            (b.hand_over?.at ?? 0) - (a.hand_over?.at ?? 0) ||
            (b.last_message_at ?? 0) - (a.last_message_at ?? 0),
        ),
    };
  }

  /** Gives a chat back to the AI before its pause is over. */
  async resume(accountId: string, customerPhone: string) {
    const found = await this.conversationRepository.resumeAgent(
      accountId,
      customerPhone,
    );
    if (!found) throw new NotFoundException('No such chat');
    return { success: true };
  }

  /** A person takes the chat: the AI stays quiet in it until it is resumed. */
  async takeOver(accountId: string, customerPhone: string, userId: string) {
    const found = await this.conversationRepository.takeOverChat(
      accountId,
      customerPhone,
      String(userId ?? ''),
    );
    if (!found) throw new NotFoundException('No such chat');
    return { success: true };
  }

  /** The `ai_reply` settings of a connected number. */
  private async aiReplyOf(accountId: string): Promise<StoredAiReply> {
    const account = await this.accountRepository.getAccount(accountId);
    if (!account) throw notConnected();
    return (
      (account.ai_reply as StoredAiReply | undefined) ?? {
        enabled: false,
        updated_time: '',
      }
    );
  }
}

const notConnected = () => new BadRequestException('WhatsApp is not connected');

const hasDetails = (settings: StoredAiReply): boolean =>
  listAiReplyFields().some(({ key }) => Boolean(settings[key]));
