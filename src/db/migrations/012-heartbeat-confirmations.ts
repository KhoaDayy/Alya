import { discordActionSchema } from './011-discord-actions.js';

export default `
  CREATE TEMP TABLE previous_discord_actions AS SELECT * FROM discord_pending_actions;
  CREATE TEMP TABLE previous_discord_action_audit AS SELECT * FROM discord_action_audit;
  DROP TABLE discord_action_audit;
  DROP TABLE discord_pending_actions;
  ${discordActionSchema(true)}
  INSERT INTO discord_pending_actions SELECT *, NULL FROM previous_discord_actions;
  INSERT INTO discord_action_audit SELECT * FROM previous_discord_action_audit;
  DROP TABLE previous_discord_action_audit;
  DROP TABLE previous_discord_actions;
`;
