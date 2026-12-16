import { describe, expect, it, jest } from '@jest/globals';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';

// Jest does not know the `@database` path alias, and no test here should reach DynamoDB.
jest.mock('@database/dynamodb/repository-services/instagram.dmAgents.service', () => ({ InstagramDmAgentsRepositoryService: class {} }), { virtual: true });
jest.mock('@database/dynamodb/repository-services/instagram.dmMessageDetails.service', () => ({ InstagramDmMessageDetailsService: class {} }), { virtual: true });
jest.mock('@database/dto/dm-agents.dto', () => ({ UNASSIGNED: 'unassigned' }), { virtual: true });

import { InstagramDmAssignmentService } from './instagram-dm-assignment.service';

const ACCOUNT = 'acc-1';
type Agent = { id: string; name: string; created_at: string; paused: boolean };
type Conversation = { id: string; account_id: string; assigned_to?: string; assigned_to_name?: string };

/** In-memory stand-ins for the two DynamoDB tables, with the same conditional semantics. */
function setup(agents: Agent[], conversations: Conversation[]) {
  const config = { agents: [...agents], auto_assign: false };
  const rows = new Map(conversations.map((c) => [c.id, { ...c }]));

  const agentsRepository = {
    getConfig: async () => ({ account_id: ACCOUNT, agents: [...config.agents], auto_assign: config.auto_assign }),
    addAgent: async (_: string, agent: Agent) => void config.agents.push(agent),
    renameAgent: async (_: string, index: number, id: string, name: string) => {
      if (config.agents[index]?.id !== id) throw new ConditionalCheckFailedException({ message: 'changed', $metadata: {} });
      config.agents[index] = { ...config.agents[index], name };
    },
    setAgentPaused: async (_: string, index: number, id: string, paused: boolean) => {
      if (config.agents[index]?.id !== id) throw new ConditionalCheckFailedException({ message: 'changed', $metadata: {} });
      config.agents[index] = { ...config.agents[index], paused };
    },
    removeAgent: async (_: string, index: number, id: string) => {
      if (config.agents[index]?.id !== id) throw new ConditionalCheckFailedException({ message: 'changed', $metadata: {} });
      config.agents.splice(index, 1);
    },
    setAutoAssign: async (_: string, enabled: boolean) => void (config.auto_assign = enabled),
  };

  const assignedTo = (agentId: string) => [...rows.values()].filter((r) => r.assigned_to === agentId).map((r) => r.id);
  const detailsRepository = {
    getConversationDetailsById: async (id: string) => rows.get(id) ?? null,
    setAssignee: async (id: string, agent: { id: string; name: string } | null, onlyIfAssignedTo?: string) => {
      const row = rows.get(id);
      if (!row || (onlyIfAssignedTo && row.assigned_to !== onlyIfAssignedTo)) return false;
      row.assigned_to = agent?.id;
      row.assigned_to_name = agent?.name;
      return true;
    },
    renameAssignee: async (id: string, agentId: string, name: string) => {
      const row = rows.get(id);
      if (row?.assigned_to === agentId) row.assigned_to_name = name;
    },
    getConversationIdsAssignedTo: async (agentId: string) => assignedTo(agentId),
    countConversationsAssignedTo: async (agentId: string) => assignedTo(agentId).length,
  };

  const service = new InstagramDmAssignmentService(agentsRepository as any, detailsRepository as any);
  return { service, config, rows };
}

const riya: Agent = { id: 'a-riya', name: 'Riya', created_at: 't', paused: false };
const aman: Agent = { id: 'a-aman', name: 'Aman', created_at: 't', paused: false };

describe('DM agent assignment', () => {
  it('adds agents and rejects a duplicate name regardless of case', async () => {
    const { service, config } = setup([riya], []);
    const added = await service.addAgent(ACCOUNT, 'Aman');
    expect(config.agents.map((a) => a.name)).toEqual(['Riya', 'Aman']);
    expect(added.id).toBeTruthy();
    await expect(service.addAgent(ACCOUNT, 'riya')).rejects.toThrow('already exists');
  });

  it('assigns and unassigns a chat of the account', async () => {
    const { service, rows } = setup([riya], [{ id: 'c1', account_id: ACCOUNT }]);
    await expect(service.assignConversation(ACCOUNT, 'c1', riya.id)).resolves.toEqual({
      id: 'c1',
      assigned_to: riya.id,
      assigned_to_name: 'Riya',
    });
    expect(rows.get('c1')).toMatchObject({ assigned_to: riya.id, assigned_to_name: 'Riya' });

    await service.assignConversation(ACCOUNT, 'c1', null);
    expect(rows.get('c1')?.assigned_to).toBeUndefined();
  });

  it("refuses another account's chat and an unknown agent", async () => {
    const { service } = setup([riya], [{ id: 'c1', account_id: 'other-account' }, { id: 'c2', account_id: ACCOUNT }]);
    await expect(service.assignConversation(ACCOUNT, 'c1', riya.id)).rejects.toThrow('Conversation not found');
    await expect(service.assignConversation(ACCOUNT, 'c2', 'nobody')).rejects.toThrow('not found');
  });

  it('renames the agent on the chats it holds', async () => {
    const { service, rows } = setup([riya], [{ id: 'c1', account_id: ACCOUNT, assigned_to: riya.id, assigned_to_name: 'Riya' }]);
    await service.renameAgent(ACCOUNT, riya.id, 'Riya S');
    expect(rows.get('c1')?.assigned_to_name).toBe('Riya S');
  });

  it('pauses and resumes an agent without touching its chats', async () => {
    const { service, config, rows } = setup([riya, aman], [{ id: 'c1', account_id: ACCOUNT, assigned_to: aman.id, assigned_to_name: 'Aman' }]);
    await expect(service.setAgentPaused(ACCOUNT, aman.id, true)).resolves.toEqual({ ...aman, paused: true });
    expect(config.agents.map((a) => a.paused)).toEqual([false, true]);
    expect(rows.get('c1')?.assigned_to).toBe(aman.id);
    await expect(service.getAgents(ACCOUNT)).resolves.toMatchObject({
      agents: [
        { id: riya.id, paused: false, assigned_count: 0 },
        { id: aman.id, paused: true, assigned_count: 1 },
      ],
    });

    await service.setAgentPaused(ACCOUNT, aman.id, false);
    expect(config.agents.map((a) => a.paused)).toEqual([false, false]);
    await expect(service.setAgentPaused(ACCOUNT, 'nobody', true)).rejects.toThrow('not found');
  });

  it('reports a conflict when the list changed while pausing', async () => {
    const { service, config } = setup([riya, aman], []);
    const pausing = service.setAgentPaused(ACCOUNT, aman.id, true);
    config.agents.shift();
    await expect(pausing).rejects.toThrow('list changed');
    expect(config.agents).toEqual([aman]);
  });

  it("moves a deleted agent's chats to another agent", async () => {
    const { service, config, rows } = setup(
      [riya, aman],
      [
        { id: 'c1', account_id: ACCOUNT, assigned_to: riya.id, assigned_to_name: 'Riya' },
        { id: 'c2', account_id: ACCOUNT, assigned_to: riya.id, assigned_to_name: 'Riya' },
        { id: 'c3', account_id: ACCOUNT, assigned_to: aman.id, assigned_to_name: 'Aman' },
      ],
    );
    await expect(service.deleteAgent(ACCOUNT, riya.id, aman.id)).resolves.toEqual({
      deleted: riya.id,
      transfer_to: aman.id,
      moved_chats: 2,
    });
    expect(config.agents.map((a) => a.id)).toEqual([aman.id]);
    expect([...rows.values()].every((r) => r.assigned_to === aman.id && r.assigned_to_name === 'Aman')).toBe(true);
  });

  it("leaves a deleted agent's chats unassigned when asked", async () => {
    const { service, rows } = setup([riya], [{ id: 'c1', account_id: ACCOUNT, assigned_to: riya.id, assigned_to_name: 'Riya' }]);
    await service.deleteAgent(ACCOUNT, riya.id, 'unassigned');
    expect(rows.get('c1')?.assigned_to).toBeUndefined();
  });

  it('refuses to transfer chats to the agent being deleted or to an unknown agent', async () => {
    const { service, config } = setup([riya], []);
    await expect(service.deleteAgent(ACCOUNT, riya.id, riya.id)).rejects.toThrow('being deleted');
    await expect(service.deleteAgent(ACCOUNT, riya.id, 'nobody')).rejects.toThrow('not found');
    expect(config.agents).toHaveLength(1);
  });
});
