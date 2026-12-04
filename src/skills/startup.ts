import { syncBundledSkills } from './bundled.js';
import { openFileSkills, skillsDir } from './fs-library.js';
import { migrateSkillStore } from './migrate.js';

/** Seed bundled skills, export the legacy SQLite store once, then read skills from the filesystem. */
export async function prepareSkills(dir = skillsDir()) {
  try {
    const migration = await migrateSkillStore({ dir });
    if (migration.status === 'migrated') {
      console.info(`Đã chuyển ${migration.skills.length} skill từ kho SQLite cũ sang ${dir}. File SQLite được giữ làm bản sao lưu.`);
    } else if (migration.status === 'incomplete') {
      const failed = migration.skills.filter(skill => skill.status === 'conflict' || skill.status === 'invalid');
      console.warn(`Chưa chuyển hết kho skill SQLite: ${failed.map(skill => `${skill.name} (${skill.status})`).join(', ')}. Chạy pnpm run skills migrate để xem chi tiết.`);
    }
  } catch {
    console.warn('Không chuyển được kho skill SQLite cũ. Chạy pnpm run skills migrate để xem chi tiết.');
  }
  try {
    const bundled = syncBundledSkills(dir);
    if (bundled.copied.length || bundled.updated.length) {
      console.info(`Skill đi kèm: thêm ${bundled.copied.length}, cập nhật ${bundled.updated.length}.`);
    }
  } catch {
    console.warn('Không đồng bộ được skill đi kèm.');
  }
  return openFileSkills({ dir });
}
