/** Single-file dashboard served at "/". No build step, no external assets. */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tasksmith cache</title>
<style>
  :root { --bg:#0f1115; --panel:#171a21; --line:#262b36; --text:#e6e8ee; --muted:#8b93a7; --hit:#3fb68b; --run:#5b8def; --fail:#e5534b; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; gap:16px; align-items:center; padding:18px 28px; border-bottom:1px solid var(--line); }
  header h1 { font-size:16px; margin:0; letter-spacing:.02em; }
  header .team { color:var(--muted); }
  header form { margin-left:auto; display:flex; gap:8px; }
  input { background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:6px; padding:7px 10px; width:260px; font:inherit; }
  button { background:var(--run); color:#fff; border:0; border-radius:6px; padding:7px 14px; font:inherit; cursor:pointer; }
  main { padding:24px 28px; display:grid; gap:20px; max-width:1100px; }
  .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
  .tile { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .tile .k { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.06em; }
  .tile .v { font-size:26px; font-variant-numeric:tabular-nums; margin-top:4px; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:16px; }
  .panel h2 { font-size:13px; margin:0 0 12px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em; }
  table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
  th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-weight:500; font-size:12px; }
  td.num, th.num { text-align:right; }
  .legend { display:flex; gap:14px; color:var(--muted); font-size:12px; margin-bottom:8px; }
  .sw { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:5px; vertical-align:-1px; }
  .err { color:var(--fail); }
  .empty { color:var(--muted); }
</style>
</head>
<body>
<header>
  <h1>tasksmith remote cache</h1><span class="team" id="team"></span>
  <form id="f"><input id="tok" type="password" placeholder="Bearer token" autocomplete="off"><button>Load</button></form>
</header>
<main>
  <div id="msg" class="empty">Enter a team token to view cache statistics.</div>
  <section class="tiles" id="tiles" hidden></section>
  <section class="panel" id="chartP" hidden><h2>Recent runs: cached vs executed tasks</h2>
    <div class="legend"><span><i class="sw" style="background:var(--hit)"></i>cached</span><span><i class="sw" style="background:var(--run)"></i>executed</span><span><i class="sw" style="background:var(--fail)"></i>failed</span></div>
    <svg id="chart" width="100%" height="160" role="img" aria-label="Stacked bars of cached, executed and failed tasks per run"></svg>
  </section>
  <section class="panel" id="runsP" hidden><h2>Recent runs</h2><table><thead><tr><th>Started</th><th class="num">Tasks</th><th class="num">Cached</th><th class="num">Executed</th><th class="num">Failed</th><th class="num">Duration</th><th class="num">Time saved</th></tr></thead><tbody id="runs"></tbody></table></section>
</main>
<script>
  let token = '';
  const $ = (id) => document.getElementById(id);
  const fmtMs = (ms) => ms < 1000 ? ms + 'ms' : ms < 60000 ? (ms/1000).toFixed(1) + 's' : (ms/60000).toFixed(1) + 'm';
  const fmtB = (b) => { const u=['B','KB','MB','GB','TB']; let i=0; while (b>=1024 && i<u.length-1) { b/=1024; i++; } return b.toFixed(i?1:0)+' '+u[i]; };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  async function load() {
    if (!token) return;
    try {
      const r = await fetch('/v1/stats', { headers: { authorization: 'Bearer ' + token } });
      if (!r.ok) throw new Error(r.status === 401 ? 'Invalid token' : 'HTTP ' + r.status);
      render(await r.json());
    } catch (e) { $('msg').hidden = false; $('msg').className = 'err'; $('msg').textContent = e.message; }
  }
  function render(s) {
    $('msg').hidden = true; $('team').textContent = 'team ' + s.team;
    const tiles = [
      ['Hit rate', s.hitRate == null ? '—' : (s.hitRate*100).toFixed(1) + '%'],
      ['Artifacts', s.artifacts.toLocaleString()],
      ['Storage', fmtB(s.bytes) + ' / ' + fmtB(s.quotaBytes)],
      ['Hits / misses', s.hits.toLocaleString() + ' / ' + s.misses.toLocaleString()],
      ['Compute saved', fmtMs(s.savedMs)],
    ];
    $('tiles').innerHTML = tiles.map(([k,v]) => '<div class="tile"><div class="k">'+k+'</div><div class="v">'+esc(v)+'</div></div>').join('');
    $('tiles').hidden = false;
    const runs = s.recentRuns.slice().reverse();
    $('runsP').hidden = $('chartP').hidden = runs.length === 0;
    $('runs').innerHTML = s.recentRuns.map((r) => '<tr><td>'+esc(new Date(r.startedAt).toLocaleString())+'</td><td class="num">'+r.tasks+'</td><td class="num">'+r.cached+'</td><td class="num">'+r.executed+'</td><td class="num">'+r.failed+'</td><td class="num">'+fmtMs(r.durationMs)+'</td><td class="num">'+fmtMs(r.savedMs)+'</td></tr>').join('');
    const svg = $('chart'); const W = svg.clientWidth || 800, H = 160, max = Math.max(1, ...runs.map((r) => r.tasks));
    const bw = Math.min(36, (W - 20) / Math.max(runs.length, 1) - 6);
    svg.innerHTML = runs.map((r, i) => {
      const x = 10 + i * (bw + 6); let y = H - 4; const parts = [['var(--hit)', r.cached], ['var(--run)', r.executed - r.failed], ['var(--fail)', r.failed]];
      return parts.map(([c, n]) => { const h = (Math.max(0, n) / max) * (H - 12); y -= h; return h ? '<rect x="'+x+'" y="'+y+'" width="'+bw+'" height="'+h+'" fill="'+c+'" rx="2"><title>'+n+'</title></rect>' : ''; }).join('');
    }).join('');
  }
  $('f').addEventListener('submit', (e) => { e.preventDefault(); token = $('tok').value.trim(); load(); });
  setInterval(load, 5000);
</script>
</body>
</html>
`;
