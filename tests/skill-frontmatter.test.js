import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateExternalSkillFrontmatter } from '../dist/skills/catalog.js';

const skill = frontmatter => `---\n${frontmatter}\n---\nFixture text.\n`;

test('Agent Skills accepts a matching lowercase name, a YAML description and publisher metadata', () => {
  const text = '\uFEFF' + skill('name: tiếng-việt-2\ndescription: >-\n  Discuss a document.\nmetadata:\n  hermes:\n    tags: [writing]');
  assert.doesNotThrow(() => validateExternalSkillFrontmatter(text.replaceAll('\n', '\r\n'), 'tiếng-việt-2'));
});

test('Agent Skills rejects invalid name, description, directory and ambiguous YAML', () => {
  for (const name of ['Translate', 'translate--text', '-translate', 'translate-', 'translate_text', 'a'.repeat(65), 'null']) {
    assert.throws(() => validateExternalSkillFrontmatter(skill(`name: ${name}\ndescription: Fixture`)), /name/);
  }
  for (const description of ['""', 'null', '[one, two]', 'a'.repeat(1025)]) {
    assert.throws(() => validateExternalSkillFrontmatter(skill(`name: translate\ndescription: ${description}`)), /description/);
  }
  assert.throws(() => validateExternalSkillFrontmatter(skill('name: translate\ndescription: Fixture'), 'another-name'), /name/);
  assert.throws(() => validateExternalSkillFrontmatter(skill('name: translate\nname: another\ndescription: Fixture')), /frontmatter/);
  assert.throws(() => validateExternalSkillFrontmatter(skill('name: &shared translate\ndescription: *shared')), /frontmatter/);
});
