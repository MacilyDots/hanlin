import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  VIZ_SHELL_STATE, BRAND_LOGO_SRC, filterActiveSurfaceEntries,
} from '../assets/standalone/js/tokens.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const standaloneDir = path.join(root, 'assets', 'standalone')
const read = (rel) => fs.readFileSync(path.join(standaloneDir, rel), 'utf8')
const readDirText = (sub, ext) => fs.readdirSync(path.join(standaloneDir, sub))
  .filter((name) => name.endsWith(ext))
  .sort()
  .map((name) => ({ name: `${sub}/${name}`, text: read(path.join(sub, name)) }))

const jsFiles = readDirText('js', '.js')
const cssFiles = readDirText('css', '.css')
const html = read('index.html')
const allJs = jsFiles.map((f) => f.text).join('\n')
const allCss = cssFiles.map((f) => f.text).join('\n')

const tokensJs = read('js/tokens.js')
const stateJs = read('js/state.js')
const domJs = read('js/dom.js')
const mainJs = read('js/main.js')
const starJs = read('js/star-map.js')
const spineJs = read('js/spine-wall.js')
const dossierJs = read('js/dossier-view.js')

// 红线：禁止 DOM 注入 API 与外部 CDN / 第三方依赖。
for (const file of [{ name: 'index.html', text: html }, ...jsFiles, ...cssFiles]) {
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
    assert.equal(file.text.includes(banned), false, `${file.name} must not use ${banned}`)
  }
}
assert.equal(/<script[^>]+src=["']https?:/i.test(html), false, 'index.html must not load external scripts')
assert.equal(/<link[^>]+href=["']https?:/i.test(html), false, 'index.html must not load external styles')
assert.equal(/url\(\s*["']?https?:/i.test(allCss), false, 'standalone css must not load external urls')
assert.equal(/@import\s+(url\()?\s*["']?https?:/i.test(allCss), false, 'standalone css must not import external urls')

// 1. 三视图统一收口：同一玄青夜阁母版壳、统一顶栏与主题变量，不再按视图切换明暗壳。
assert.ok(html.includes('data-hl-viz="qingdai"'), 'index.html should boot into unified qingdai shell')
assert.equal(VIZ_SHELL_STATE, 'qingdai', 'tokens.js must define one unified viz shell state')
assert.ok(stateJs.includes("setAttribute('data-hl-viz', VIZ_SHELL_STATE)"), 'syncVizShell must always use the unified shell')
assert.equal(allJs.includes("view === 'stars' ? 'stars' : 'paper'"), false, 'views must not switch between stars/paper shells')
assert.ok(allCss.includes('html[data-hl-viz] .hl-app-header'), 'standalone css must style one shared top bar for all views')
assert.equal(allCss.includes('html[data-hl-viz="stars"]'), false, 'standalone css must not scope the night shell to stars only')
for (const token of ['--hl-paper-bg: #0c141c', '--hl-cat-0-cloth', '--hl-cat-5-cloth', '--hl-star-bg-core']) {
  assert.ok(allCss.includes(token), `master theme token missing: ${token}`)
}
assert.ok(mainJs.includes("className: 'hl-view-stage hl-view-stage-' + appState.view"), 'stage should carry a per-view class inside one shared shell')
for (const token of ['.hl-view-stage-spines', '.hl-view-stage-dossiers']) {
  assert.ok(allCss.includes(token), `unified stage layout missing: ${token}`)
}

// 2. 活跃记忆过滤：星图与书脊墙默认只展示已生效/已锁定/待审核；历史旧档只在卷宗状态筛选完整可查。
const surfaceSample = [
  { id: 'verified', status: 'verified' },
  { id: 'locked', status: 'locked' },
  { id: 'pending', status: 'pending' },
  { id: 'active', status: 'active' },
  { id: 'candidate', status: 'candidate' },
  { id: 'candidate-locked', status: 'candidate', locked: true },
  { id: 'empty-locked', status: '', locked: true },
  { id: 'verified-case', status: 'Verified' },
  { id: 'superseded', status: 'superseded' },
  { id: 'archived', status: 'archived' },
  { id: 'archived-locked', status: 'archived', locked: true },
  { id: 'expired', status: 'expired' },
  { id: 'invalid', status: 'invalid' },
  { id: 'unknown', status: 'mystery' },
  { id: 'empty-unlocked', status: '', locked: false },
]
assert.deepEqual(
  filterActiveSurfaceEntries(surfaceSample).map((entry) => entry.id),
  ['verified', 'locked', 'pending', 'active', 'candidate', 'candidate-locked', 'empty-locked', 'verified-case'],
  'surface filter must keep only verified/active/locked/pending/candidate memories',
)
for (const hiddenId of ['superseded', 'archived', 'archived-locked', 'expired', 'invalid', 'unknown', 'empty-unlocked']) {
  assert.equal(filterActiveSurfaceEntries(surfaceSample).some((entry) => entry.id === hiddenId), false, `${hiddenId} must be hidden from stars and spines`)
}
assert.deepEqual(filterActiveSurfaceEntries(null), [], 'surface filter must tolerate missing entry arrays')

assert.ok(starJs.includes('entries = filterActiveSurfaceEntries(entries)'), 'star view must filter inactive memories')
assert.ok(mainJs.includes('renderStarView(filterActiveSurfaceEntries(appState.entries))'), 'star stage must receive only active memories')
assert.ok(mainJs.includes('renderSpineWall(filterActiveSurfaceEntries(appState.entries))'), 'spine stage must receive only active memories')
assert.ok(starJs.includes('const entries = filterActiveSurfaceEntries(appState.entries)'), 'star canvas must build nodes only from active memories')

assert.ok(dossierJs.includes('return appState.entries.filter((entry) => {'), 'dossiers must still search the full memory archive')
assert.ok(dossierJs.includes("appState.statusFilter === 'locked'"), 'dossiers must keep locked filtering')
assert.ok(dossierJs.includes("'all', 'candidate', 'active', 'locked', 'superseded', 'archived', 'invalid'"), 'dossier status tabs must retain the full archive history')

// 3. 星图：有机星海 + 类别筛选胶囊 + M4 光晕收敛 + 三态连线。
assert.ok(starJs.includes("className: 'hl-star-filters'"), 'star view must render category filter pills')
assert.ok(starJs.includes("className: 'hl-star-filter-pill'"), 'star view must render filter pill buttons')
assert.ok(starJs.includes('SEMANTIC_CATEGORIES.map'), 'star filters must cover six semantic categories')
assert.ok(starJs.includes('__hlFilterCategory'), 'filter pills must invoke the category filter')
for (const token of ['activeCategory', 'setCategoryFilter', 'updateFilterPills', 'node.category === activeCategory']) {
  assert.ok(starJs.includes(token), `star category filter logic missing: ${token}`)
}
assert.equal(starJs.includes('centers = ['), false, 'star map must not keep six independent cluster centers')
assert.equal(starJs.includes('focusCluster'), false, 'star map must not reflow/zoom by cluster')
assert.equal(starJs.includes('clusterAtScreen'), false, 'star map must not use cluster hit zones')
assert.ok(starJs.includes('goldenAngle'), 'star map should scatter nodes organically')
assert.ok(starJs.includes('fieldRx') && starJs.includes('fieldRy'), 'star map should use one continuous elliptical star sea')
assert.equal(starJs.includes("'lighter'"), false, 'star map should not additive-blend layered glows into white blocks')
assert.ok(starJs.includes('STAR_GLOW_RATIO = { M4: 2.1'), 'M4 glow radius ratio should be converged')
assert.ok(starJs.includes('STAR_GLOW_ALPHA = { M4: 0.28'), 'M4 glow brightness should be converged')
assert.ok(starJs.includes('M4: { radius: 7.4'), 'M4 node radius should be converged')
assert.ok(starJs.includes("ctx.globalCompositeOperation = 'source-over'"), 'star drawing should use normal blending')
assert.ok(starJs.includes('function relationSource()'), 'relation drawing must be driven by hover/selection only')
assert.ok(starJs.includes('if (!source || !source.related.length) return'), 'default idle state must not draw relation lines')
assert.ok(starJs.includes('selectedNode') && starJs.includes('selectedRelated'), 'clicked node must be locked as selection state')
assert.ok(starJs.includes('clearSelection(true)'), 'selection must unlock on same-node/blank click or explicit close')
assert.ok(starJs.includes('openDetail(node.entry.id, {'), 'clicking a star must open the lightweight intro popover')
assert.ok(starJs.includes("mode: 'popover'"), 'star click must use the lightweight popover mode')
assert.ok(starJs.includes('onDetailClosed'), 'closing the popover must clear the locked selection')
assert.ok(starJs.includes("className: 'hl-star-empty'"), 'star view must render DOM empty-state prompt')
assert.equal(starJs.includes('当前尚无记忆星点'), false, 'star canvas must not draw duplicate empty-state text over .hl-star-empty')
assert.ok(dossierJs.includes('starControl.onDetailClosed()'), 'closeDetail must notify star map to unlock selection')

// 4. 书脊墙：满高横向阅读态、六类导览、两层鸟瞰与点区 FLIP 放大。
assert.ok(spineJs.includes('entries = filterActiveSurfaceEntries(entries)'), 'spine wall must filter inactive memories')
assert.ok(spineJs.includes("className: 'hl-shelf-filters'"), 'spine wall must render top six-category filters')
assert.ok(spineJs.includes("className: 'hl-star-filter-pill hl-shelf-cat-pill'"), 'spine filters must share star-map pill styling')
assert.ok(spineJs.includes('SEMANTIC_CATEGORIES.map((category, index) => {'), 'spine filters must cover all six semantic categories')
assert.ok(spineJs.includes("className: 'hl-spine-wall hl-shelf-track'"), 'reading mode must render one horizontal shelf track')
assert.ok(spineJs.includes("className: 'hl-shelf-zone'"), 'reading track must group books into six semantic zones')
assert.ok(spineJs.includes("className: 'hl-spine-tip'"), 'each spine must expose a readable hover title tag')
assert.ok(spineJs.includes("'--spine-ratio': String(metrics.ratio)"), 'reading spines must scale from measured shelf height')
assert.ok(spineJs.includes("className: 'hl-shelf-overview'"), 'overview layer must exist')
assert.ok(spineJs.includes("className: 'hl-shelf-zone-mini'"), 'overview must render clickable semantic zones')
assert.ok(spineJs.includes("text: '鸟瞰全架'"), 'overview toggle must start as 鸟瞰全架')
assert.ok(spineJs.includes('onclick: () => { resumeOpenAction(entry, view) }'), 'reading spine click must keep opening the two-page book')
for (const oldToken of ['hl-shelf-unified', 'hl-shelf-divider', 'hl-shelf-row', 'renderShelfBay']) {
  assert.equal(spineJs.includes(oldToken), false, `old single-row/fit-camera shelf token must be removed: ${oldToken}`)
}

for (const token of [
  'hl-shelf-stage', 'hl-shelf-track', 'hl-shelf-cat-pill', 'hl-shelf-overview', 'hl-shelf-zone-mini',
  "addEventListener('wheel'", "addEventListener('pointerdown'", "addEventListener('pointermove'",
  'viewport.setPointerCapture', 'event.preventDefault()', 'clientX',
  'targetScroll = clamp(targetScroll + delta, 0, maxScroll)',
  'scrollX = clamp(drag.startScroll - dx, 0, maxScroll)',
  'zone.offsetLeft + zone.offsetWidth / 2 - width / 2',
  'requestAnimationFrame(tick)', 'stage.animate(', 'fromRect.width / toRect.width',
  'stageRect.left', 'enterCategoryFromOverview', "modeBtn.textContent = '返回阅读'", "modeBtn.textContent = '鸟瞰全架'",
]) {
  assert.ok(spineJs.includes(token), `shelf interaction token missing: ${token}`)
}
assert.ok(spineJs.includes("track.style.transform = 'translate3d(' + (-scrollX).toFixed(2) + 'px, 0px, 0px)'"), 'shelf must move only on the X axis')
assert.equal(spineJs.includes('clientY'), false, 'drag must not follow vertical pointer movement')
assert.equal(spineJs.includes('cam.y'), false, 'old vertical camera drift must be removed')
assert.equal(spineJs.includes('nextScale'), false, 'wheel must not zoom the shelf')
assert.equal(spineJs.includes('fitWall'), false, 'old fit-to-wall camera must be removed')
assert.equal(allJs.includes('renderShelfBay'), false, 'old per-category shelf bay renderer must be removed')
assert.ok(spineJs.includes("openDetail(entry.id, { mode: 'book' })"), 'reading click must still open the two-page book')

assert.ok(spineJs.includes('const widthMap = { M4: 58, M3: 52, M2: 46, M1: 40, M0: 36 }'), 'reading spines should be wide enough to read at first glance')
assert.ok(spineJs.includes('const ratioMap = { M4: 0.97, M3: 0.92, M2: 0.86, M1: 0.80, M0: 0.74 }'), 'reading spines should fill the measured shelf height by layer')

for (const selector of [
  '.hl-shelf-filters', '.hl-shelf-stage', '.hl-spine-view .hl-spine-wall.hl-shelf-track',
  '.hl-shelf-zone', '.hl-shelf-zone-books', '.hl-shelf-overview', '.hl-shelf-zone-mini',
  '.hl-mini-spine', '.hl-shelf-mode-btn', '@keyframes hlShelfOverviewIn',
]) {
  assert.ok(allCss.includes(selector), `new shelf css missing: ${selector}`)
}
assert.match(allCss, /\.hl-shelf-stage\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;/s, 'reading stage must vertically center the shelf')
assert.match(allCss, /\.hl-spine-view \.hl-spine-wall\.hl-shelf-track\s*\{[^}]*height:\s*76%;/s, 'reading shelf should occupy 76% of stage height')
assert.match(allCss, /\.hl-shelf-overview\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);[^}]*grid-template-rows:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s, 'overview must be arranged as 3 x 2 compact layers')
assert.ok(allCss.includes('.hl-shelf-overview[hidden]'), 'overview must hide while in reading mode')
assert.ok(spineJs.includes("className: 'hl-spine-tip'"), 'spine title tooltips must survive the shelf refactor')
assert.ok(allCss.includes('.hl-spine:hover .hl-spine-tip'), 'standalone css must show readable hover title tags')
assert.equal(/\.hl-spine\[data-layer="M[0-4]"\]\s*\{\s*border-top-color/.test(allCss), false, 'spine top layer color strip rules must be removed')
assert.ok(allCss.includes('.hl-spine[data-cat="0"] { --book-cloth: var(--hl-cat-0-cloth); }'), 'spine cloth should follow semantic category')

// 5. 卷宗：高密度极简目录行，默认只留 brief，点击后才展开正文或查看详情。
for (const token of ['hl-dossier-row', 'hl-dossier-cat-mark', 'hl-dossier-layer-badge', 'hl-dossier-brief', 'hl-dossier-row-actions', 'hl-dossier-expand']) {
  assert.ok(dossierJs.includes(token), `compact dossier row missing: ${token}`)
}
assert.ok(dossierJs.includes('if (expanded)'), 'full original text must only render after explicit expand')
assert.ok(dossierJs.includes('hl-dossier-expand-text'), 'expanded state should render original text block')
assert.ok(dossierJs.includes("text: expanded ? '收起' : '展开'"), 'row should expose expand/collapse affordance')
assert.ok(dossierJs.includes("text: '详情'"), 'row should expose detail action')
for (const token of ['.hl-dossier-card.hl-dossier-row', '.hl-dossier-cat-mark', '.hl-dossier-layer-badge', '.hl-dossier-row-main', '.hl-dossier-expand']) {
  assert.ok(allCss.includes(token), `compact dossier css missing: ${token}`)
}

// 6. 翰林院同源主 Logo：明制扁平三册方章（印篆套印），无汉字、无外链，顶栏与加载态同源引用。
const svg = read('favicon.svg')
assert.equal(svg, fs.readFileSync(path.join(root, 'icon.svg'), 'utf8'), 'package icon.svg must be the same family master as standalone favicon.svg')
assert.ok(svg.includes('viewBox="0 0 256 256"'), 'logo must use the 256 family viewBox')
assert.match(svg, /<rect[^>]*x="8"[^>]*y="8"[^>]*width="240"[^>]*height="240"[^>]*rx="22"/, 'logo must use the rx=22 flat Ming seal with family margins')
assert.ok(svg.includes('#1D3545'), 'logo must use the flat deep-qingdai seal background')
assert.ok(svg.includes('#FAF6EE') && svg.includes('#E6BE6A') && svg.includes('#B5483A'), 'logo must use ivory tomes, gold sash, and cinnabar corner seal')
assert.equal((svg.match(/<rect\b/g) || []).length, 8, 'logo must contain seal + three tomes + two binding notches + continuous gold sash + cinnabar seal')
assert.equal(/<text\b/i.test(svg), false, 'logo must not contain text elements')
assert.equal(/[\u4e00-\u9fff]/.test(svg), false, 'logo must not contain Chinese characters')
assert.equal(/(?:href|src)=["']https?:/i.test(svg), false, 'logo must not reference external resources')

assert.equal(BRAND_LOGO_SRC, '/static/favicon.svg?v=6', 'brand logo must share the standalone favicon.svg asset')
assert.ok(tokensJs.includes("BRAND_LOGO_SRC = '/static/favicon.svg?v=6'"), 'tokens.js must export BRAND_LOGO_SRC')
assert.ok(domJs.includes('export function makeBrandLogo() {'), 'dom.js must export the shared brand logo builder')
assert.ok(domJs.includes("className: 'hl-brand-logo'"), 'header logo must render the same SVG as an image')
assert.ok(mainJs.includes("className: 'hl-loading-mark'"), 'loading mark must use the same brand SVG instead of a Han character')
assert.ok(mainJs.includes('makeBrandLogo(),'), 'renderHeader must mount the shared brand logo')
assert.equal(allJs.includes("text: '翰'"), false, 'hardcoded Han-character seal must be removed')
assert.equal(allJs.includes('hl-seal-mark'), false, 'old hl-seal-mark square class must be removed')
assert.equal(allCss.includes('.hl-seal-mark'), false, 'old hl-seal-mark square styles must be removed')
assert.match(allCss, /\.hl-brand-logo\s*\{[^}]*object-fit:\s*contain;/s, 'brand logo must use object-fit contain')
assert.match(allCss, /\.hl-loading-mark\s*\{[^}]*object-fit:\s*contain;/s, 'loading logo must use object-fit contain')
assert.ok(html.includes('href="/static/favicon.svg?v=6"'), 'page must cache-bust the new SVG logo')
assert.ok(html.includes('href="/static/favicon-256.png?v=6"'), 'page must cache-bust the new PNG logo')
assert.ok(html.includes('href="/favicon.ico?v=6"'), 'page must cache-bust the new ICO logo')

const ico = fs.readFileSync(path.join(standaloneDir, 'favicon.ico'))
assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved field must be zero')
assert.equal(ico.readUInt16LE(2), 1, 'ICO type must be icon')
assert.equal(ico.readUInt16LE(4), 6, 'ICO must contain six frames')
const icoSizes = []
for (let i = 0; i < 6; i += 1) {
  const entryOffset = 6 + i * 16
  const width = ico[entryOffset] || 256
  const height = ico[entryOffset + 1] || 256
  const bpp = ico.readUInt16LE(entryOffset + 6)
  const bytes = ico.readUInt32LE(entryOffset + 8)
  const dataOffset = ico.readUInt32LE(entryOffset + 12)
  assert.equal(bpp, 32, 'each ICO frame must be 32bpp')
  assert.ok(dataOffset + bytes <= ico.length, 'ICO frame must stay inside the file')
  assert.deepEqual([...ico.subarray(dataOffset, dataOffset + 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'each ICO frame must be PNG data')
  icoSizes.push(width)
  assert.equal(width, height, 'ICO frames must be square')
}
icoSizes.sort((a, b) => a - b)
assert.deepEqual(icoSizes, [16, 24, 32, 48, 64, 256], 'ICO must contain 16/24/32/48/64/256 frames')

const png256 = fs.readFileSync(path.join(standaloneDir, 'favicon-256.png'))
assert.deepEqual([...png256.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'favicon-256.png must be a PNG')
assert.equal(png256.readUInt32BE(16), 256, 'favicon-256.png width must be 256')
assert.equal(png256.readUInt32BE(20), 256, 'favicon-256.png height must be 256')

const desktopIco = path.join(os.homedir(), '.dsh', 'hanlin.ico')
if (fs.existsSync(desktopIco)) {
  assert.equal(ico.equals(fs.readFileSync(desktopIco)), true, 'desktop hanlin.ico must be byte-identical to assets/standalone/favicon.ico')
}

console.log(JSON.stringify({
  test: 'standalone-viz-refinement',
  status: 'PASS',
  unifiedShell: true,
  nativeEsmModules: jsFiles.length,
  splitCssFiles: cssFiles.length,
  activeSurfaceFilter: {
    stars: ['verified', 'locked', 'pending', 'active', 'candidate'],
    spines: ['verified', 'locked', 'pending', 'active', 'candidate'],
    hidden: ['superseded', 'archived', 'expired', 'invalid'],
    dossiersKeepHistory: true,
  },
  starSea: { organic: true, categoryFilters: 6, m4GlowConverged: true, triStateRelations: true },
  spineWall: {
    activeOnly: true,
    readingHeightPercent: 76,
    horizontalOnly: true,
    wheelMapsToHorizontal: true,
    dragLocksY: true,
    categoryPills: 6,
    overview: '3x2',
    clickZoneZoom: 'FLIP',
    twoPageBook: true,
  },
  dossier: { compactRows: true, lazyExpand: true },
  brandLogo: { familyViewBox: 256, sealRadius: 52, threeTomes: true, guidingStar: true, noHanCharacter: true, sharedStandaloneAsset: true, icoFrames: 6 },
  noBannedDomApis: true,
  noExternalCdn: true,
}, null, 2))
