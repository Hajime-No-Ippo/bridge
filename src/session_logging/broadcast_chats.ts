import { config } from '../agent_config/config';

/** Every chat relay.ts sends to, or checks a message/button belongs to. */
export const chats = () => [...config.allowedChatIds];
