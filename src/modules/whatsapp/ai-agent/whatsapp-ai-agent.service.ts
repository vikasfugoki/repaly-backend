import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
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
  parseTestMessages,
  SKILL_PRESETS,
} from './agent-config';

/** The Lambda that answers customers. It also answers the test chat, so a test is the real thing. */
const CHATBOT_FUNCTION = 'whatsapp_processor';

/** What the test chat returns: see `try_out` in ai_reply.py. */
interface TestAnswer {
  reply: string;
  /** Products it would send after the reply, as text. */
  products: string[];
  /** The tools it used on the way, in order. */
  did: Record<string, unknown>[];
}

/** The saved item without its keys and dates. */
const configOf = ({
  name,
  instructions,
  skills,
  actions,
}: AgentConfig): AgentConfig => ({ name, instructions, skills, actions });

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

  constructor(
    private readonly agentRepository: WhatsappAiAgentRepositoryService,
    private readonly conversationRepository: WhatsappConversationRepositoryService,
    private readonly accountRepository: WhatsappBusinessAccountRepositoryService,
    private readonly shopifyRepository: WhatsappShopifyConnectionRepositoryService,
    environmentService: EnvironmentService,
  ) {
    this.lambda = new LambdaClient({
      region: environmentService.getEnvVariable('AWS_REGION'),
      credentials: {
        accessKeyId: environmentService.getEnvVariable('AWS_ACCESS_ID'),
        secretAccessKey: environmentService.getEnvVariable('AWS_SECRET_KEY'),
      },
    });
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
  async save(accountId: string, body: { agent?: unknown; enabled?: unknown }) {
    const { agent, enabled } = body ?? {};
    if (agent === undefined && enabled === undefined) {
      throw new BadRequestException('Send agent, enabled or both.');
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false.');
    }
    const settings = await this.aiReplyOf(accountId);
    const config = agent === undefined ? undefined : parseAgent(agent);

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
  async test(accountId: string, body: { messages?: unknown; agent?: unknown }) {
    const messages = parseTestMessages(body?.messages);
    const agent = body.agent === undefined ? undefined : parseAgent(body.agent);

    const response = await this.lambda.send(
      new InvokeCommand({
        FunctionName: CHATBOT_FUNCTION,
        Payload: JSON.stringify({
          source: 'repaly.ai_agent_test',
          account_id: accountId,
          messages,
          agent,
        }),
      }),
    );
    const answer = JSON.parse(
      response.Payload?.transformToString() || '{}',
    ) as Partial<TestAnswer> & { error?: string };
    if (response.FunctionError) {
      console.error('The AI agent test failed:', answer);
      throw new BadGatewayException(
        'The AI could not answer just now. Please try again.',
      );
    }
    if (answer.error) throw new BadRequestException(answer.error);
    // A deployed Lambda from before test chats takes this for an empty queue.
    if (typeof answer.reply !== 'string') {
      throw new BadGatewayException('Test chats are not available yet.');
    }
    return {
      success: true,
      reply: answer.reply,
      products: answer.products ?? [],
      did: answer.did ?? [],
    };
  }

  // ---- what it left for the team --------------------------------------------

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
