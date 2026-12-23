/**
 * Pure hierarchical folder-tree builder for the Capsio Browser Connector destination dropdown.
 * Converts flat relative paths from `/v1/projects` (e.g. `["Baseline", "Survey/2025"]`)
 * into a nested tree matching Capsio's literature sidebar (folders only).
 */

/**
 * Normalizes a relative folder path into clean slash-separated segments.
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function normalizeFolderPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
}

/**
 * Builds a sorted hierarchical folder tree from flat relative folder paths.
 * Synthesizes intermediate parent nodes when a nested path appears without its parent.
 *
 * @param {string[] | null | undefined} folders
 * @returns {Array<{ name: string, path: string, children: Array<any> }>}
 */
export function buildFolderTree(folders) {
  const roots = [];
  const byPath = new Map();

  for (const raw of folders || []) {
    const clean = normalizeFolderPath(raw);
    if (!clean) continue;
    const parts = clean.split('/');
    let parentPath = '';
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const fullPath = parentPath ? `${parentPath}/${name}` : name;
      if (!byPath.has(fullPath)) {
        const node = { name, path: fullPath, children: [] };
        byPath.set(fullPath, node);
        if (parentPath && byPath.has(parentPath)) {
          byPath.get(parentPath).children.push(node);
        } else {
          roots.push(node);
        }
      }
      parentPath = fullPath;
    }
  }

  const sortNodes = (nodes) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }));
    for (const node of nodes) {
      if (node.children.length > 0) sortNodes(node.children);
    }
  };
  sortNodes(roots);
  return roots;
}

/**
 * Returns every ancestor folder path for a nested folder (used to auto-expand the active path).
 * Example: `"Survey/2025/Video"` -> `["Survey", "Survey/2025"]`.
 *
 * @param {string | null | undefined} folderPath
 * @returns {string[]}
 */
export function ancestorFolderPaths(folderPath) {
  const clean = normalizeFolderPath(folderPath);
  if (!clean) return [];
  const parts = clean.split('/');
  const result = [];
  for (let i = 1; i < parts.length; i++) {
    result.push(parts.slice(0, i).join('/'));
  }
  return result;
}
