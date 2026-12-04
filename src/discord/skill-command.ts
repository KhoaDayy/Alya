import { SlashCommandBuilder } from 'discord.js';
import type { AutocompleteInteraction } from 'discord.js';
import type { SkillLibrary } from '../skills/library.js';
import { visibleSkills } from './turn-skills.js';

export const skillCommand = new SlashCommandBuilder()
  .setName('skill')
  .setDescription('Nạp một skill rồi nhờ Alya làm việc')
  .addStringOption(option => option.setName('name').setDescription('Tên skill').setRequired(true).setAutocomplete(true))
  .addStringOption(option => option.setName('request').setDescription('Việc cần làm với skill này').setMaxLength(1_800))
  .toJSON();

/** Autocomplete choices: names first matched by prefix, then by substring in the name or description. */
export function skillChoices(library: SkillLibrary | undefined, query: string) {
  if (!library) return [];
  const needle = query.trim().toLowerCase();
  const skills = visibleSkills(library);
  const rank = (name: string, description: string) => !needle || name.startsWith(needle) ? 0
    : name.includes(needle) ? 1 : description.toLowerCase().includes(needle) ? 2 : 3;
  return skills.map(skill => ({ skill, rank: rank(skill.name, skill.description) }))
    .filter(({ rank }) => rank < 3)
    .sort((a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name))
    .slice(0, 25)
    .map(({ skill }) => ({ name: `${skill.name} · ${skill.description}`.slice(0, 100), value: skill.name }));
}

export async function answerSkillAutocomplete(interaction: AutocompleteInteraction, library: SkillLibrary | undefined) {
  await interaction.respond(skillChoices(library, interaction.options.getFocused()));
}
