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

type ChoiceOptions = {
  /** Tools this bot can offer at all, from its configured providers. Turn-level routing may still narrow them. */
  readonly toolAvailable?: (name: string) => boolean;
  readonly now?: () => number;
};

const snapshotTtlMs = 30_000;
const snapshots = new WeakMap<SkillLibrary, { at: number; skills: ReturnType<typeof visibleSkills> }>();
const alwaysOffered = new Set(['get_calendar_date', 'skills_list', 'skill_view']);

/** Reuse one snapshot across keystrokes so autocomplete does not reread every skill bundle per key. */
function cachedSkills(library: SkillLibrary, toolAvailable: (name: string) => boolean, now: number) {
  const cached = snapshots.get(library);
  if (cached && now - cached.at < snapshotTtlMs) return cached.skills;
  // Turn routing has not run yet. Only guaranteed tools can rule out a fallback here.
  const skills = visibleSkills(library, toolAvailable, undefined, name => alwaysOffered.has(name));
  snapshots.set(library, { at: now, skills });
  return skills;
}

/** Autocomplete choices: names first matched by prefix, then by substring in the name or description. */
export function skillChoices(library: SkillLibrary | undefined, query: string, options: ChoiceOptions = {}) {
  if (!library) return [];
  const needle = query.trim().toLowerCase();
  const skills = cachedSkills(library, options.toolAvailable ?? (() => true), (options.now ?? Date.now)());
  const rank = (name: string, description: string) => !needle || name.startsWith(needle) ? 0
    : name.includes(needle) ? 1 : description.toLowerCase().includes(needle) ? 2 : 3;
  return skills.map(skill => ({ skill, rank: rank(skill.name, skill.description) }))
    .filter(({ rank }) => rank < 3)
    .sort((a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name))
    .slice(0, 25)
    .map(({ skill }) => ({ name: `${skill.name} · ${skill.description}`.slice(0, 100), value: skill.name }));
}

export async function answerSkillAutocomplete(
  interaction: AutocompleteInteraction, library: SkillLibrary | undefined, options: ChoiceOptions = {},
) {
  await interaction.respond(skillChoices(library, interaction.options.getFocused(), options));
}
