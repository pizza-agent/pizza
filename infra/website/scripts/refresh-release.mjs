import { writeFile } from 'node:fs/promises';
const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'pizza-website-build' };
// The newest release may still be uploading assets (or be an empty tag), so walk
// back through recent releases until one carries all three desktop downloads.
const list = await fetch('https://api.github.com/repos/pizza-agent/pizza/releases?per_page=10', { headers, signal: AbortSignal.timeout(15000) });
if (!list.ok) throw new Error(`GitHub release lookup failed: ${list.status}`);
const releases = await list.json();
const find = (release, pattern) => {
 const asset = release.assets.find(a => pattern.test(a.name));
 if (!asset || !asset.browser_download_url.startsWith('https://github.com/pizza-agent/pizza/releases/download/')) return null;
 return asset.browser_download_url;
};
let release = null, data = null;
for (const candidate of releases) {
 if (candidate.draft || candidate.prerelease) continue;
 const macos = find(candidate, /macos_arm64\.dmg$/);
 const windows = find(candidate, /windows_x64-setup\.exe$/);
 const linux = find(candidate, /linux_x64\.AppImage$/);
 if (macos && windows && linux) {
  release = candidate;
  data = { version: candidate.tag_name, page: candidate.html_url, macos, windows, linux };
  break;
 }
}
if (!data) throw new Error('No recent release has verified desktop assets');
await writeFile(new URL('../src/release.json', import.meta.url), JSON.stringify(data, null, 2) + '\n');
console.log(`Updated public download links for ${data.version}`);
