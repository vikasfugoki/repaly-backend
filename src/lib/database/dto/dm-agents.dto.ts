import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export const UNASSIGNED = 'unassigned';

export class DmAgentNameDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  name: string;
}

export class SetDmAutoAssignDto {
  @IsBoolean()
  enabled: boolean;
}

export class SetDmAgentPausedDto {
  @IsBoolean()
  paused: boolean;
}

export class AssignDmConversationDto {
  /** Agent id to assign the chat to, or null to leave it unassigned. */
  @ValidateIf((o: AssignDmConversationDto) => o.agent_id !== null)
  @IsString()
  @IsNotEmpty()
  agent_id: string | null;
}

export class DeleteDmAgentQueryDto {
  /** Agent id that takes over the deleted agent's chats, or "unassigned". */
  @IsString()
  @IsNotEmpty()
  transfer_to: string;
}
