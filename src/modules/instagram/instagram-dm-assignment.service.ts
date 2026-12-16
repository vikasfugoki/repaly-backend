import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import {
  DmAgent,
  InstagramDmAgentsRepositoryService,
} from '@database/dynamodb/repository-services/instagram.dmAgents.service';
import { InstagramDmMessageDetailsService } from '@database/dynamodb/repository-services/instagram.dmMessageDetails.service';
import { UNASSIGNED } from '@database/dto/dm-agents.dto';

const MAX_AGENTS = 50;
const WRITE_CONCURRENCY = 10;

/**
 * Human agents an Instagram account's DM chats are assigned to.
 *
 * A chat's assignee lives on its `instagram_messages_details` row as
 * `assigned_to` (agent id) and `assigned_to_name`; no `assigned_to` means
 * Unassigned. New chats are assigned round-robin by the
 * handleSendMessageWebSocket Lambda when the account has `auto_assign` on, and
 * by the unpaqd_agent Lambda for Unpaqd. Both must skip agents with `paused`.
 */
@Injectable()
export class InstagramDmAssignmentService {
  constructor(
    private readonly agentsRepository: InstagramDmAgentsRepositoryService,
    private readonly messageDetailsRepository: InstagramDmMessageDetailsService,
  ) {}

  async getAgents(accountId: string) {
    const config = await this.agentsRepository.getConfig(accountId);
    const agents = await Promise.all(
      config.agents.map(async (agent) => ({
        ...agent,
        assigned_count:
          await this.messageDetailsRepository.countConversationsAssignedTo(
            agent.id,
          ),
      })),
    );
    return { auto_assign: config.auto_assign, agents };
  }

  async addAgent(accountId: string, name: string): Promise<DmAgent> {
    const { agents } = await this.agentsRepository.getConfig(accountId);
    if (agents.length >= MAX_AGENTS) {
      throw new BadRequestException(
        `An account can have at most ${MAX_AGENTS} agents`,
      );
    }
    this.assertNameFree(agents, name);

    const agent: DmAgent = {
      id: uuidv4(),
      name,
      created_at: new Date().toISOString(),
      paused: false,
    };
    await this.agentsRepository.addAgent(accountId, agent);
    return agent;
  }

  async renameAgent(
    accountId: string,
    agentId: string,
    name: string,
  ): Promise<DmAgent> {
    const { agents } = await this.agentsRepository.getConfig(accountId);
    const index = this.indexOf(agents, agentId);
    this.assertNameFree(agents, name, agentId);

    await this.whileListUnchanged(() =>
      this.agentsRepository.renameAgent(accountId, index, agentId, name),
    );

    const ids =
      await this.messageDetailsRepository.getConversationIdsAssignedTo(agentId);
    await this.inBatches(ids, (id) =>
      this.messageDetailsRepository.renameAssignee(id, agentId, name),
    );

    return { ...agents[index], name };
  }

  /**
   * Pauses or resumes the agent. Its chats stay with it, and staff can still
   * assign chats to it by hand; only the automatic turns skip a paused agent.
   */
  async setAgentPaused(
    accountId: string,
    agentId: string,
    paused: boolean,
  ): Promise<DmAgent> {
    const { agents } = await this.agentsRepository.getConfig(accountId);
    const index = this.indexOf(agents, agentId);

    await this.whileListUnchanged(() =>
      this.agentsRepository.setAgentPaused(accountId, index, agentId, paused),
    );
    return { ...agents[index], paused };
  }

  /**
   * Deletes the agent after moving its chats to `transferTo` (another agent's
   * id, or "unassigned"). The chats move first, so a failure leaves the agent
   * in place and the delete can be retried.
   */
  async deleteAgent(accountId: string, agentId: string, transferTo: string) {
    const { agents } = await this.agentsRepository.getConfig(accountId);
    const index = this.indexOf(agents, agentId);

    let target: DmAgent | null = null;
    if (transferTo !== UNASSIGNED) {
      if (transferTo === agentId) {
        throw new BadRequestException(
          'Cannot transfer chats to the agent being deleted',
        );
      }
      target = agents[this.indexOf(agents, transferTo)];
    }

    let moved = await this.moveChats(agentId, target);
    await this.whileListUnchanged(() =>
      this.agentsRepository.removeAgent(accountId, index, agentId),
    );
    // Round robin may have handed the agent a new chat before it was removed.
    moved += await this.moveChats(agentId, target);

    return {
      deleted: agentId,
      transfer_to: target ? target.id : UNASSIGNED,
      moved_chats: moved,
    };
  }

  async setAutoAssign(accountId: string, enabled: boolean) {
    await this.agentsRepository.setAutoAssign(accountId, enabled);
    return { auto_assign: enabled };
  }

  async assignConversation(
    accountId: string,
    conversationId: string,
    agentId: string | null,
  ) {
    const conversation =
      await this.messageDetailsRepository.getConversationDetailsById(
        conversationId,
      );
    if (!conversation || conversation.account_id !== accountId) {
      throw new NotFoundException('Conversation not found');
    }

    let agent: DmAgent | null = null;
    if (agentId !== null) {
      const { agents } = await this.agentsRepository.getConfig(accountId);
      agent = agents[this.indexOf(agents, agentId)];
    }

    const updated = await this.messageDetailsRepository.setAssignee(
      conversationId,
      agent && { id: agent.id, name: agent.name },
    );
    if (!updated) {
      throw new NotFoundException('Conversation not found');
    }

    return {
      id: conversationId,
      assigned_to: agent?.id ?? null,
      assigned_to_name: agent?.name ?? null,
    };
  }

  private async moveChats(
    fromAgentId: string,
    target: DmAgent | null,
  ): Promise<number> {
    const ids =
      await this.messageDetailsRepository.getConversationIdsAssignedTo(
        fromAgentId,
      );
    const results = await this.inBatches(ids, (id) =>
      this.messageDetailsRepository.setAssignee(
        id,
        target && { id: target.id, name: target.name },
        fromAgentId,
      ),
    );
    return results.filter(Boolean).length;
  }

  private indexOf(agents: DmAgent[], agentId: string): number {
    const index = agents.findIndex((agent) => agent.id === agentId);
    if (index === -1) {
      throw new NotFoundException(`Agent ${agentId} not found`);
    }
    return index;
  }

  private assertNameFree(agents: DmAgent[], name: string, exceptId?: string) {
    const taken = agents.some(
      (agent) =>
        agent.id !== exceptId &&
        agent.name.toLowerCase() === name.toLowerCase(),
    );
    if (taken) {
      throw new ConflictException(`An agent named "${name}" already exists`);
    }
  }

  /** List writes are conditioned on the slot still holding the agent read earlier. */
  private async whileListUnchanged(write: () => Promise<void>) {
    try {
      await write();
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        throw new ConflictException(
          'The agent list changed meanwhile; reload and try again',
        );
      }
      throw error;
    }
  }

  private async inBatches<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results: R[] = [];
    for (let i = 0; i < items.length; i += WRITE_CONCURRENCY) {
      results.push(
        ...(await Promise.all(items.slice(i, i + WRITE_CONCURRENCY).map(fn))),
      );
    }
    return results;
  }
}
