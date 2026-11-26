/** 比较两个导出备份中的同步内容，按资料库顺序定位首处差异。 */
import { readFileSync } from 'node:fs';
import { parseBackup } from '../src/services/libraryBackup.ts';

function syncedContent(file) {
  const { library: { spaces, preferences } } = parseBackup(readFileSync(file, 'utf8'));
  return { spaces, preferences };
}

function firstDifference(a, b, path) {
  if (a === b) return;

  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = firstDifference(a[index], b[index], `${path}[${index}]`);
      if (difference) return difference;
    }
    return;
  }

  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const difference = firstDifference(a[key], b[key], `${path}.${key}`);
      if (difference) return difference;
    }
    return;
  }

  return path;
}

function compare(files) {
  if (files.length !== 2) {
    console.error('用法：node scripts/compare-backups.mjs <A.json> <B.json>');
    return 2;
  }

  let difference;
  try {
    difference = firstDifference(syncedContent(files[0]), syncedContent(files[1]), 'library');
  } catch (error) {
    console.error(`无法比较备份：${error.message}`);
    return 2;
  }

  if (difference) {
    console.error(`备份有差异：${difference}`);
    return 1;
  }

  console.log('两份备份的同步内容一致。');
  return 0;
}

process.exitCode = compare(process.argv.slice(2));
