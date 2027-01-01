/* 折线图：纯 SVG，无外部依赖；支持左右双 Y 轴（量级差异大的序列分别归一化） */
function fpLineChart(series, w, h, pad, opts){
  if(!Array.isArray(series) || !series.length) return '';
  const L = pad.l, R = pad.r, T = pad.t, B = pad.b;
  const iw = w - L - R, ih = h - T - B;
  const Ls = series.filter(s => s.axis !== 'right');
  const Rs = series.filter(s => s.axis === 'right');
  const allL = Ls.flatMap(s => s.data).filter(v => v !== null && v !== undefined && isFinite(v));
  /* 有数值范围时按范围定标（历史数据含负值/阈值线时用），否则沿用「0 起点 + 峰值 ×1.15」 */
  const hasRange = !!(opts && isFinite(opts.min) && isFinite(opts.max) && opts.max > opts.min);
  const minL = hasRange ? opts.min : Math.min(0, ...allL);
  let maxL = hasRange ? opts.max : (Math.max(...allL) * 1.15 || 1);
  if(maxL <= minL) maxL = minL + 1;
  const maxR = Rs.length ? Math.max(1, ...Rs.flatMap(s => s.data.map(v => (v === null || v === undefined || !isFinite(v)) ? 0 : v))) * 1.5 : 0;
  const n = series[0].data.length;
  const x = i => L + (iw * i) / Math.max(1, n - 1);
  const yL = v => T + ih - (ih * (v - minL)) / (maxL - minL);
  const yR = v => T + ih - (ih * v) / maxR;
  const grid = [0, .25, .5, .75, 1].map(f =>
    `<line class="gl" x1="${L}" y1="${(T + ih * f).toFixed(1)}" x2="${w - R}" y2="${(T + ih * f).toFixed(1)}"/>`).join('');
  /* 刻度格式化：量程很小时（如全 0 时兜底 0~1、右轴 0~1.5）不能四舍五入成重复的 0/1 */
  const fmtTick = (v, span) => {
    if(!isFinite(v)) return '';
    if(Math.abs(span) < 0.05) return String(Math.round(v));
    if(Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
    const step = Math.abs(span) / 2;
    return String(Number(v.toFixed(step < 1 ? 2 : 1)));
  };
  const spanL = maxL - minL;
  const labels = [0, .5, 1].map(f => {
    const v = minL + spanL * (1 - f);
    return `<text class="ax" x="${L - 6}" y="${(T + ih * f + 3.5).toFixed(1)}" text-anchor="end">${fmtTick(v, spanL)}</text>`;
  }).join('');
  const labelsR = Rs.length ? [0, .5, 1].map(f => {
    const v = maxR * (1 - f);
    return `<text class="ax" x="${w - R + 6}" y="${(T + ih * f + 3.5).toFixed(1)}">${fmtTick(v, maxR)}</text>`;
  }).join('') : '';
  /* 折线按「连续段」拼接：序列里的 null 表示这一段没有采集到数据（历史页 BAD 采样），
     遇到就在那里断开，不能把两侧的点直接连起来 */
  const segments = arr => {
    const segs = [];
    let cur = [];
    arr.forEach((v, i) => {
      if(v === null || v === undefined || !isFinite(v)){ if(cur.length) segs.push(cur); cur = []; }
      else cur.push([i, v]);
    });
    if(cur.length) segs.push(cur);
    return segs;
  };
  const paths = series.map(s => {
    const y = s.axis === 'right' ? yR : yL;
    const dash = s.dash ? ` stroke-dasharray="${s.dash}"` : '';
    /* flat：常量序列（阈值线）只取首尾两点画水平线，避免把同一个值铺成 n 个点 */
    if(s.flat){
      const d = `M${x(0).toFixed(1)},${y(s.data[0]).toFixed(1)} L${x(n - 1).toFixed(1)},${y(s.data[0]).toFixed(1)}`;
      return `<path class="al" d="${d}" stroke="${s.color}"${dash}/>`;
    }
    return segments(s.data).map(seg => {
      const d = seg.map((p, k) => `${k ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
      const area = `<path class="ar" d="${d} L${x(seg[seg.length - 1][0]).toFixed(1)},${(T + ih).toFixed(1)} L${x(seg[0][0]).toFixed(1)},${(T + ih).toFixed(1)} Z" fill="${s.color}"/>`;
      return (s.noArea ? '' : area) + `<path class="al" d="${d}" stroke="${s.color}"${dash}/>`;
    }).join('');
  }).join('');
  /* 缺数据区间：null 段画一条浅灰底带并标出起止时刻。
     原来这里只是留白，大片空白看着像图表没渲染出来；色带 + 时间戳能直接说明「这段没采到」。 */
  const gapBands = (() => {
    const s0 = series.find(s => !s.noArea && !s.flat && s.axis !== 'right');
    if(!s0) return '';
    const arr = s0.data;
    const xl = (opts && opts.xlab) || null;
    const fmt = i => (xl && xl[i]) || '';
    const isGap = v => v === null || v === undefined || !isFinite(v);
    let html = '', i = 0, lastRight = -999;
    while(i < arr.length){
      if(isGap(arr[i])){
        let j = i;
        while(j < arr.length && isGap(arr[j])) j++;
        /* 取断口两侧的真实采样点作锚点，让色带正好覆盖整段空白 */
        const a = Math.max(0, i - 1), b = Math.min(arr.length - 1, j);
        const xa = x(a), xb = x(b), wide = xb - xa;
        const span = (fmt(a) || fmt(i)) + '–' + (fmt(b) || fmt(j - 1));
        html += `<rect class="gap" x="${xa.toFixed(1)}" y="${T}" width="${Math.max(2, wide).toFixed(1)}" height="${ih}"><title>${escHtml(span + ' 无数据')}</title></rect>`;
        /* 时间戳：宽就写「起–止」，窄就只写起点时刻并把文字居中压在色带上
           （8.5px 小字 + 白描边，压在曲线或阈值线上也能读） */
        const full = wide >= 74;
        const txt = full ? span : (fmt(i) || fmt(a));
        const tw = txt.length * 5.2;
        const cx = full ? xa + 3 : xa + wide / 2;
        const left = full ? cx : cx - tw / 2;
        if(txt && left > lastRight + 3){
          html += `<text class="gp" x="${cx.toFixed(1)}" y="${(T + 10).toFixed(1)}"${full ? '' : ' text-anchor="middle"'}>${escHtml(txt)}</text>`;
          lastRight = left + tw;
        }
        i = j;
      }else i++;
    }
    return html;
  })();
  /* 刻度密度按可用宽度算：固定只标 5 个点（0/3/6/9/末点）会让中间一大段没有任何时间可读 */
  const tickCount = (opts && opts.xticks) ? -1 : Math.max(2, Math.min(n, Math.floor(iw / 78)));
  const xticks = (opts && opts.xticks) ? opts.xticks
    : Array.from({length: Math.max(2, tickCount)}, (_, k) => Math.round(k * (n - 1) / (Math.max(2, tickCount) - 1)))
        .filter((v, i, a) => a.indexOf(v) === i);
  const xlab = (opts && opts.xlab) || null;
  /* xticks 既支持概览用的数据下标数组，也支持 {i,label,anchor} 对象：
     历史页因此可以把读数落在真正的整点位置上，并给首尾标签换上防裁切的锚点 */
  const xlabels = xticks.map(t => {
    const isObj = t && typeof t === 'object';
    const idx = isObj ? t.i : t;
    const label = isObj ? (t.label == null ? '' : t.label) : (xlab ? xlab[idx] : idx + 'h');
    const anchor = isObj && t.anchor ? t.anchor : 'middle';
    return `<text class="ax" x="${x(idx).toFixed(1)}" y="${h - 6}" text-anchor="${anchor}">${label}</text>`;
  }).join('');
  /* 越限点标记（历史数据用）：落在采样序列上的高亮点 */
  const dots = (opts && opts.dots) ? opts.dots.map(d =>
    `<circle cx="${x(d.i).toFixed(1)}" cy="${yL(d.v).toFixed(1)}" r="2.6" fill="${d.color || '#DC2626'}"/>`).join('') : '';
  /* 逐点数值：透明命中圆 + 原生 <title>，悬停即可看到「时间 · 系列 值」。
     点数过多（历史页分钟级采样）时跳过，避免 DOM 膨胀。 */
  /* 历史页等自绘十字线的调用方可传 opts.noTips 关闭原生逐点 title，避免和自定义读数重复 */
  const tips = (!opts || !opts.noTips) && n <= 60 ? series.filter(s => !s.noArea).map(s => s.data.map((v, i) => {
    if(v === null || v === undefined || !isFinite(v)) return '';   /* 断开处不放命中点 */
    const y = s.axis === 'right' ? yR(v) : yL(v);
    const label = (xlab ? xlab[i] : i + 'h') + ' · ' + (s.name ? s.name + ' ' : '') + v;
    return `<circle cx="${x(i).toFixed(1)}" cy="${y.toFixed(1)}" r="6" fill="none" pointer-events="all"><title>${label}</title></circle>`;
  }).join('')).join('') : '';
  /* 不用 preserveAspectRatio="none"：拉伸会让坐标轴文字横向变形；viewBox 宽度按容器实测传入 */
  return `<svg viewBox="0 0 ${w} ${h}">${grid}${gapBands}${labels}${labelsR}${paths}${dots}${tips}${xlabels}</svg>`;
}
/* 概览时间戳统一格式：MM-DD HH:mm:ss（跨天演示时不会只剩时分秒导致误判为实时） */
function ovNowText(){
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
/* 内容签名守卫：10s 状态轮询 / 3s 实时批次 / 30s 自动刷新都会重算概览，
   HTML 未变化时不重建节点，避免悬停/焦点被冲掉与无谓重排 */
function ovSetHtml(el, html){
  if(!el) return false;
  if(el._gwHtml === html) return false;
  el._gwHtml = html;
  el.innerHTML = html;
  return true;
}
function ovSetText(el, text){
  if(!el) return false;
  if(el.textContent === text) return false;
  el.textContent = text;
  return true;
}
/* 12 个点 = 最近 12 个小时桶：x 轴给真实时刻，而不是 0h~11h
   （后者会被读成凌晨 0 点到 11 点，且刷新后永远从 0h 起，与「最近 12 小时」对不上） */
function ovTrendXLabels(n){
  const out = [], h = new Date().getHours();
  for(let i = 0; i < n; i++) out.push(String((h - (n - 1 - i) + 48) % 24).padStart(2, '0') + ':00');
  return out;
}
/* 横轴刻度必须等间距：13 个点 = 12 个区间，按 2 / 3 / 4 / 6 小时一格都能整除。
   原来是「按比例四舍五入取整」，11 个区间除不尽，就出现 01:00 / 04:00 / 05:00 这种忽宽忽窄 */
function ovTrendTicks(n, iw){
  const span = n - 1;
  const maxTicks = Math.max(3, Math.floor(iw / 78));
  let step = span;
  for(const s of [1, 2, 3, 4, 6, 8, 12, 24]){
    if(span % s) continue;
    if(span / s + 1 <= maxTicks){ step = s; break; }
  }
  const out = [];
  for(let i = 0; i <= span; i += step) out.push(i);
  return out;
}
/* 采集量趋势只在有启用的测点时才有意义；否则应显示空态，而不是继续画模拟曲线 */
function ovHasEnabledPoints(){
  return Object.keys(deviceMeta).some(d => (devicePoints[d] || []).some(p => p.en !== false));
}
/* 概览告警列表的显示顺序：错误 > 警告 > 提示；同级按 24h 触发次数降序 */
const OV_LEVEL_RANK = {error:0, warn:1, info:2};
function ovSortTriggers(list){
  return list.slice().sort((a, b) =>
    (OV_LEVEL_RANK[a.r.level] ?? 9) - (OV_LEVEL_RANK[b.r.level] ?? 9)
    || (b.hits || 0) - (a.hits || 0));
}
/* 通道名称 / 物理口统一从模型取，树 DOM 只作为旧数据兜底 */
function ovChName(chId){
  const c = channelConfigs[chId] || {};
  return c.name || c.label || chId;
}
function ovChPort(chId, row){
  const c = channelConfigs[chId] || {};
  if(c.mode === 'network' && c.network && c.network.ip){
    return c.network.ip + (c.network.port ? ':' + c.network.port : '');
  }
  if(c.mode !== 'network' && c.serial && c.serial.port) return c.serial.port;
  return (row && row.querySelector('.tail') ? row.querySelector('.tail').textContent.trim() : '').split(/\s+/)[0] || '';
}
/* 协议分布可能聚合多个驱动实例：只有一个周期时显示周期，两种时显示两个值，更多时显示「多周期」 */
function ovCycleText(cycles){
  const arr = Array.from(cycles || []).sort((a, b) => a - b);
  if(!arr.length) return '周期 —';
  if(arr.length > 2) return '多周期';
  return '周期 ' + arr.join('/') + ' ms';
}
/* 概览趋势图：宽度按容器实测；单独成函数，供 ResizeObserver 在布局变化时重绘 */
let ovTrendSig = '';
function renderOvTrend(){
  const el = $('#ovTrend');
  const statsEl = $('#ovTrendStats');
  const more = $('#ovTrendMore');
  $$('#ovTrendRange button').forEach(b => {
    const on = Number(b.dataset.h) === ovTrendRange;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const hint = $('#ovTrendHint');
  const live = typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
  const rangeBox = $('#ovTrendRange');
  if(live){
    /* P1-D：用后端 GET /api/diagnostics/stats?period=day 的真实统计替换空态（成功率 / 延迟 / 错误分布 / 设备统计） */
    if(rangeBox) rangeBox.style.display = 'none';
    const cache = (GwLiveBridge.getOverviewCache ? GwLiveBridge.getOverviewCache() : {}) || {};
    const stats = cache.stats;
    if(!stats && !(cache.trend && Array.isArray(cache.trend.buckets) && cache.trend.buckets.length)){
      if(!cache.attemptedAt){
        if(typeof GwLiveBridge.loadOverviewLive === 'function'){
          GwLiveBridge.loadOverviewLive(true).then(() => {
            if(typeof curPage !== 'undefined' && curPage === 'overview') renderOverview();
          }).catch(() => null);
        }
        if(hint) hint.textContent = '正在加载后端采集统计…';
        const wsig = 'live-wait|' + el.clientWidth;
        if(ovTrendSig === wsig) return;
        ovTrendSig = wsig;
        el.innerHTML = '<div class="fp-empty">正在加载后端采集统计…</div>';
        if(statsEl) statsEl.innerHTML = '';
        if(more) more.hidden = false;
        return;
      }
      /* 已尝试加载仍无统计/趋势：显示失败或空态，不再自动触发下一轮加载形成死循环 */
      const msg = cache.failed ? '加载后端采集统计失败，请稍后点击刷新重试' : '当前没有可展示的采集统计数据';
      if(hint){ hint.textContent = msg; hint.title = msg; }
      const wsig = 'live-empty|' + el.clientWidth + '|' + (cache.failed ? 'fail' : 'empty');
      if(ovTrendSig !== wsig){
        ovTrendSig = wsig;
        ovSetHtml(el, `<div class="fp-empty">${escHtml(msg)}`
          + (cache.failed ? ' <button type="button" class="ov-link-btn" data-ov-retry="1">重试</button>' : '')
          + '</div>');
      }
      if(statsEl) statsEl.innerHTML = '';
      if(more) more.hidden = true;
      return;
    }
    /* 真实采集趋势图：GET /api/diagnostics/trend?hours=12（按固定时间桶聚合落库样本） */
    const trend = cache.trend;
    const tBuckets = (trend && Array.isArray(trend.buckets)) ? trend.buckets : [];
    const legendEl = $('#ovTrendLegend');
    if(tBuckets.length){
      const chartW = Math.max(360, Math.round(el.clientWidth || 560));
      const good = tBuckets.map(b => Number(b.good) || 0);
      const bad = tBuckets.map(b => Math.max(0, (Number(b.total) || 0) - (Number(b.good) || 0)));
      const labels = tBuckets.map(b => {
        const d = new Date(Number(b.timestamp));
        const p = n => String(n).padStart(2, '0');
        return p(d.getHours()) + ':' + p(d.getMinutes());
      });
      const totalSamples = tBuckets.reduce((a, b) => a + (Number(b.total) || 0), 0);
      const goodSamples = tBuckets.reduce((a, b) => a + (Number(b.good) || 0), 0);
      const badSamples = totalSamples - goodSamples;
      const peakGood = Math.max(1, ...good);
      const failNote = cache.failed ? ' · 刷新失败，显示上次数据' : '';
      const sig = 'live-trend|' + chartW + '|' + (cache.failed ? 'fail' : 'ok') + '|' + JSON.stringify([tBuckets.length, totalSamples, goodSamples, good[tBuckets.length - 1], peakGood]);
      if(ovTrendSig === sig) return;
      ovTrendSig = sig;
      const bucketMin = Math.max(1, Math.round(Number(trend.bucket_secs || 0) / 60));
      if(hint){ hint.textContent = '近 12 小时 · ' + bucketMin + ' 分钟/桶' + failNote; hint.title = '数据来自 GET /api/diagnostics/trend'; }
      const l1 = $('#ovTrendLeg1'), l2 = $('#ovTrendLeg2');
      if(l1) l1.textContent = '正常采样';
      if(l2) l2.textContent = '异常/存疑（右轴）';
      if(legendEl) legendEl.hidden = false;
      el.innerHTML = fpLineChart([
        {data: good, color:'#2563EB', name:'正常采样'},
        {data: bad, color:'#F59E0B', axis:'right', name:'异常/存疑'}
      ], chartW, 168, {l:34, r:34, t:10, b:20}, {xlab: labels});
      el.setAttribute('aria-label', '采集量趋势：近 12 小时正常采样 ' + goodSamples + ' 条，异常或存疑 ' + badSamples + ' 条');
      if(statsEl) statsEl.innerHTML =
        `<span><b>${goodSamples}</b>正常采样</span>` +
        `<span><b>${badSamples}</b>异常/存疑</span>` +
        `<span><b>${peakGood}</b>单桶峰值</span>` +
        `<span><b>${tBuckets.length}</b>个时间桶</span>`;
      if(more) more.hidden = false;
      return;
    }
    if(legendEl) legendEl.hidden = true;
    const statFailNote = cache.failed ? ' · 刷新失败，显示上次数据' : '';
    if(hint){ hint.textContent = '近 24 小时采集统计' + statFailNote; hint.title = '数据来自 GET /api/diagnostics/stats?period=day'; }
    const s = stats.summary || {};
    const errors = Array.isArray(stats.error_dist) ? stats.error_dist : [];
    const devices = Array.isArray(stats.device_stats) ? stats.device_stats : [];
    const buses = Array.isArray(stats.bus_stats) ? stats.bus_stats : [];
    const sig = 'live|' + el.clientWidth + '|' + (cache.failed ? 'fail' : 'ok') + '|' + JSON.stringify([s.total_reads, s.success_rate, s.avg_latency_ms, s.total_data_points, s.total_stored_points, errors.slice(0, 8), devices.length, buses.length]);
    if(ovTrendSig === sig) return;
    ovTrendSig = sig;
    const lcard = (k, v, u) => `<div class="pt-card"><div class="pc-k">${escHtml(k)}</div><div class="pc-v">${escHtml(v)}${u ? `<small>${escHtml(u)}</small>` : ''}</div></div>`;
    const rate = s.success_rate;
    const lat = s.avg_latency_ms;
    const maxErr = Math.max(1, ...errors.map(e => Number(e.count) || 0));
    el.innerHTML = `<div class="ov-live-block">`
      + `<div class="pt-cards">`
      + lcard('总读取', s.total_reads === undefined || s.total_reads === null ? '—' : String(s.total_reads), '次')
      + lcard('采集成功率', rate === undefined || rate === null ? '—' : Number(rate).toFixed(1), rate === undefined || rate === null ? '' : '%')
      + lcard('平均延迟', lat === undefined || lat === null ? '—' : String(lat), lat === undefined || lat === null ? '' : 'ms')
      + lcard('采集点', s.total_data_points === undefined || s.total_data_points === null ? '—' : String(s.total_data_points), '个')
      + lcard('实际落库样本', s.total_stored_points === undefined || s.total_stored_points === null ? '—' : String(s.total_stored_points), '条')
      + `</div>`
      + (errors.length
        ? `<div class="gw-mt10"><h4>错误类型分布</h4>` + errors.slice(0, 6).map(e =>
            `<div class="ov-live-errbar"><span class="gw-err-name" title="${escHtml(e.error_type)}">${escHtml(e.error_type)}</span>`
            + `<div class="bar"><i data-w="${(Number(e.count) / maxErr * 100).toFixed(1)}%"></i></div>`
            + `<span class="num gw-nowrap">${escHtml(String(e.count))}（${Number(e.percentage || 0).toFixed(1)}%）</span></div>`).join('')
            + `</div>`
        : '<div class="fp-hint gw-mt8">窗口内没有采集错误记录</div>')
      + (devices.length
        ? `<div class="gw-mt10"><h4>设备采集统计（前 ${Math.min(6, devices.length)} 台）</h4>`
          + '<div class="pt-table-wrap gw-maxh150"><table class="pt-table"><thead><tr><th>设备</th><th>成功率</th><th>平均延迟</th><th>健康建议</th></tr></thead><tbody>'
          + devices.slice(0, 6).map(d => `<tr><td>${escHtml(d.device_name || d.device_id || '—')}</td>`
            + `<td>${d.success_rate === null || d.success_rate === undefined ? '—' : Number(d.success_rate).toFixed(1) + '%'}</td>`
            + `<td>${d.avg_latency_ms === null || d.avg_latency_ms === undefined ? '—' : d.avg_latency_ms + ' ms'}</td>`
            + `<td>${escHtml(d.suggestion || d.health || '—')}</td></tr>`).join('')
          + '</tbody></table></div></div>'
        : '')
      + `</div>`;
    gwHydrateStyles(el);
    el.setAttribute('aria-label', '实时采集统计：成功率 ' + (rate == null ? '无数据' : rate + '%') + '，平均延迟 ' + (lat == null ? '无数据' : lat + ' 毫秒'));
    if(statsEl) statsEl.innerHTML =
      `<span><b>${devices.length}</b>台设备统计</span><span><b>${buses.length}</b>条总线统计</span><span>数据来自 /api/diagnostics/stats</span>`;
    if(more) more.hidden = false;
    return;
  }
  if(rangeBox) rangeBox.style.display = '';
  const mockLegend = $('#ovTrendLegend');
  if(mockLegend) mockLegend.hidden = false;
  const ml1 = $('#ovTrendLeg1'), ml2 = $('#ovTrendLeg2');
  if(ml1) ml1.textContent = '成功采集';
  if(ml2) ml2.textContent = '失败重试（右轴）';
  if(hint){ hint.textContent = '最近 ' + ovTrendRange + ' 小时 · 测点/分钟'; hint.title = ''; }
  /* 没有启用测点时不再画模拟曲线：空态会同时让「查看历史」不可用 */
  if(!ovHasEnabledPoints()){
    const sig = 'empty|' + ovTrendRange + '|' + el.clientWidth;
    if(ovTrendSig === sig) return;
    ovTrendSig = sig;
    el.innerHTML = '<div class="fp-empty">暂无启用测点，采集量趋势不可用</div>';
    el.setAttribute('aria-label', '暂无启用测点，采集量趋势不可用');
    if(statsEl) statsEl.innerHTML = '';
    if(more) more.hidden = true;
    return;
  }
  if(more) more.hidden = false;
  const chartW = Math.max(360, Math.round(el.clientWidth || 560));
  const n = Math.min(ovTrend.ok.length, ovTrendRange + 1);
  const ok = ovTrend.ok.slice(-n);
  const retry = ovTrend.retry.slice(-n);
  /* 数据与宽度都没变就直接返回：30 秒刷新与 ResizeObserver 会重复触达，
     每回都重建 SVG 会闪一下，并把鼠标悬停的 <title> 重置掉 */
  const sig = chartW + '|' + new Date().getHours() + '|' + ovTrendRange + '|' + ok.join(',') + '|' + retry.join(',');
  if(ovTrendSig === sig) return;
  ovTrendSig = sig;
  el.innerHTML = fpLineChart([
    {data: ok, color:'#2563EB', name:'成功采集'},
    {data: retry, color:'#F59E0B', axis:'right', name:'失败重试'}
  ], chartW, 168, {l:34, r:34, t:10, b:20}, {
    xlab: ovTrendXLabels(ok.length),
    xticks: ovTrendTicks(ok.length, chartW - 34 - 34)
  });
  const lastOk = ok[ok.length - 1];
  const peakOk = Math.max(...ok);
  const lastRetry = retry[retry.length - 1];
  if(statsEl) statsEl.innerHTML =
    `<span><b>${lastOk}</b>当前成功（测点/分）</span>` +
    `<span><b>${peakOk}</b>区间峰值</span>` +
    `<span><b>${lastRetry}</b>当前失败重试</span>`;
  el.setAttribute('aria-label',
    '采集量趋势：最近' + ovTrendRange + '小时，成功采集当前 ' + lastOk +
    ' 测点/分钟，区间峰值 ' + peakOk + '；失败重试当前 ' + lastRetry + '。');
}
let ovCheckData = [];
let ovCheckOpen = -1;

/* live 当前告警统一构造：仅当 /api/alarm-events/active 快照成功且未被标记失败时使用，
   否则返回 null 让调用方回退到活动快照（alarm-trigger-list），避免用空数组遮蔽回退路径。 */
function ovLiveCurrentFromSnap(snap){
  if(!snap || !snap.at || snap.currentFailed || !Array.isArray(snap.current)) return null;
  return snap.current.map(c => ({
    r: { id:c.rule_id, name:c.name, level:c.level, dev:c.dev, pt:c.pt, cond:c.cond, hi:c.hi, lo:c.lo, action:c.action, en:'1' },
    hits: c.hits || 1, value: c.value, unit: c.unit || '', triggered_at: c.triggered_at
  }));
}
function renderOverview(){
  const live = typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
  const lvStatus = (live && GwLiveBridge.getStatus) ? (GwLiveBridge.getStatus() || {}) : {};
  const hasLvStatus = live && typeof lvStatus.online_devices === 'number';
  const ovCache = (live && GwLiveBridge.getOverviewCache) ? (GwLiveBridge.getOverviewCache() || {}) : {};
  const alarmSnap = (live && GwLiveBridge.getAlarmSnapshot) ? (GwLiveBridge.getAlarmSnapshot() || {}) : null;
  const liveCurrentRows = live ? ovLiveCurrentFromSnap(alarmSnap) : null;
  const liveAlarmFailed = !!(live && alarmSnap && alarmSnap.at && (alarmSnap.currentFailed || alarmSnap.eventsFailed));
  if(live && !(typeof GwApi !== 'undefined' && GwApi.isAuthenticated === false) && typeof GwLiveBridge.loadOverviewLive === 'function' && !ovCache.at && !ovCache.attemptedAt){
    GwLiveBridge.loadOverviewLive(true).then(() => {
      if(typeof curPage !== 'undefined' && curPage === 'overview') renderOverview();
    }).catch(() => null);
  }
  const healthProblems = (ovCache.health && Array.isArray(ovCache.health.problems)) ? ovCache.health.problems : [];
  const busLoadMap = new Map(((ovCache.busLoad && Array.isArray(ovCache.busLoad)) ? ovCache.busLoad : [])
    .map(b => [String((b && b.bus) || ''), b]));
  const devs = Object.keys(deviceMeta);
  const chs = $$('#tree .tree-row.ch');
  const points = devs.reduce((n, d) => n + (devicePoints[d] || []).length, 0);
  /* 在线口径直接读模型：通道连接看 runtime.conn（与通道树圆点是同一个源），
     设备在线统一走 isDeviceOnline（与南向页左栏/状态栏同口径）；
     设备真实离线（meta.offline）单独用于配置体检「离线设备」 */
  const chIsOffline = () => !runtime.conn;
  const devIsOnline = key => {
    const m = deviceMeta[key];
    if(!m) return false;
    return typeof isDeviceOnline === 'function'
      ? isDeviceOnline(m)
      : (m.offline !== true && m.enabled !== '停用');
  };
  const devIsOffline = key => deviceMeta[key]?.offline === true;
  const chEnabled = row => {
    const c = channelConfigs[row.dataset.ch];
    return !(c && c.enabled === '停用');
  };
  const enabledChs = chs.filter(chEnabled);
  const pausedSet = (live && GwLiveBridge.getPausedBuses) ? GwLiveBridge.getPausedBuses() : new Set();
  const pausedEnabledChs = enabledChs.filter(r => pausedSet.has(r.dataset.ch)).length;
  const devTotal = devs.length;
  const devOffline = devs.filter(d => !devIsOnline(d)).length;
  const devOnline = devTotal - devOffline;
  const devOfflineState = devs.filter(devIsOffline).length;
  const onlineCh = enabledChs.filter(r => !chIsOffline(r)).length;
  const onlineRate = enabledChs.length ? Math.round((onlineCh / enabledChs.length) * 100) : 0;
  /* 告警 KPI / 待关注 / 查看全部统一使用同一事实源：live 优先 /active 当前告警，
     失败或未就绪时回退活动快照 alarmTriggerList；mock 直接使用规则推导。 */
  const trig = liveCurrentRows ? liveCurrentRows : alarmTriggerList();
  const alarmErr = trig.filter(t => t.r.level === 'error').length;
  /* 协议分布：按「实际在用」的协议聚合。一台网关通常只跑 1~2 个协议，
     所以除了测点数，还要带上设备数 / 在线数 / 采集周期，行数少时也读得出信息。
     周期按驱动实例收集到 Set：同一协议多实例时不再误用第一个实例的周期 */
  const protoStat = {};
  devs.forEach(d => {
    const m = deviceMeta[d];
    const pr = m.protoName || m.drv || '未知';
    const o = protoStat[pr] || (protoStat[pr] = {points:0, devs:0, online:0, cycles:new Set()});
    o.points += (devicePoints[d] || []).length;
    o.devs += 1;
    if(devIsOnline(d)) o.online += 1;
    const drvId = m.drv || (typeof chOwnerId === 'function' ? chOwnerId(m.chId) : '') || m.protoName || pr;
    const dc = driverConfigs[drvId];
    if(dc){
      const cyc = Number(drvAcq(dc).cycle);
      if(cyc > 0) o.cycles.add(cyc);
    }
  });
  /* 转发成功率只在存在启用目标时才有意义：无目标时值显示「—」，与脚注口径一致 */
  const fwOn = typeof fwTargets !== 'undefined' && fwTargets.some(t => t.on);
  /* 设备按通道归组：KPI（通道负载）、通道状态表、配置体检都要用，先算一次 */
  const devByCh = {};
  Object.entries(deviceMeta).forEach(([k, m]) => {
    (devByCh[m.chId] = devByCh[m.chId] || []).push({key:k, meta:m});
  });
  /* 质量戳统计：与工作台点位表、历史明细、北向 pointStatus 同一套 GOOD / UNCERTAIN / BAD。
     停用测点（en=false）不计入分母，否则「质量好」会被一堆没在采的点稀释 */
  const qStat = {GOOD:0, UNCERTAIN:0, BAD:0};
  const badReason = {};
  let ptOff = 0;
  devs.forEach(d => (devicePoints[d] || []).forEach(p => {
    if(p.en === false){ ptOff++; return; }
    const k = String(p.q || 'GOOD').toUpperCase();
    if(qStat[k] === undefined) qStat.GOOD++; else qStat[k]++;
    if(k === 'BAD' && p.qr) badReason[p.qr] = (badReason[p.qr] || 0) + 1;
  }));
  const qOn = qStat.GOOD + qStat.UNCERTAIN + qStat.BAD;
  /* 质量健康度按占比判色：40 个点里 1 个超时不该整块标红 */
  const qRate = qOn ? qStat.GOOD / qOn : 1;
  const badTop = Object.entries(badReason).sort((a, b) => b[1] - a[1])[0];
  const reasonText = r => (typeof Q_REASON !== 'undefined' && Q_REASON[r]) || r;
  const badTopText = badTop ? (' · ' + reasonText(badTop[0]) + ' ' + badTop[1]) : '';
  /* 通道轮询负载（估算）：启用测点数 × 单点耗时 ÷ 采集周期。
     单点耗时按通道类型取经验值（以太网 ~6ms、串口 ~28ms）；周期按通道所属驱动实例取。
     停用测点不参与轮询，因此不能进入负载分子。 */
  const chPtCost = chId => (channelConfigs[chId] && channelConfigs[chId].mode === 'network') ? 6 : 28;
  const chCycle = chId => {
    const c = channelConfigs[chId] || {};
    const owner = (typeof chOwnerId === 'function' ? chOwnerId(chId) : '') || c.drv || c.proto;
    const acq = drvAcq(driverConfigs[owner]);
    const n = Number(acq.cycle);
    return n > 0 ? n : 1000;
  };
  const chPtCount = chId => (devByCh[chId] || []).reduce((s, d) =>
    s + (devicePoints[d.key] || []).filter(p => p.en !== false).length, 0);
  const chLoad = chId => Math.round(chPtCount(chId) * chPtCost(chId) / chCycle(chId) * 100);
  const chLoads = enabledChs.map(r => ({chId: r.dataset.ch, load: chLoad(r.dataset.ch)}));
  const maxCh = chLoads.reduce((a, b) => (b.load > a.load ? b : a), {chId:'', load:0});
  const maxChLabel = escHtml((channelConfigs[maxCh.chId] || {}).label || maxCh.chId || '—');
  /* 采集吞吐：趋势最后一桶是「测点 / 分钟」，折算成报文 / 秒 */
  const pps = Math.round(ovTrend.ok[ovTrend.ok.length - 1] / 60);
  const trigHits = trig.reduce((n, t) => n + (t.hits || 0), 0);
  /* 动作决定界面可见性：只有「记录日志 + 界面告警」的规则进「当前告警」列表，
     只记日志的规则仍计入 KPI（与报警页「触发中」数一致），并在脚注里分开写清楚 */
  const uiTrig = trig.filter(t => t.r.action === 'log+ui');
  const quietN = trig.length - uiTrig.length;
  const liveActiveCount = liveCurrentRows
    ? (alarmSnap && typeof alarmSnap.currentTotal === 'number' ? alarmSnap.currentTotal : liveCurrentRows.length)
    : trig.length;
  const alarmCount = live ? liveActiveCount : trig.length;
  const alarmSorted = live
    ? trig.slice().sort((a, b) =>
        (OV_LEVEL_RANK[a.r.level] ?? 9) - (OV_LEVEL_RANK[b.r.level] ?? 9)
        || (b.triggered_at || 0) - (a.triggered_at || 0) || (b.hits || 0) - (a.hits || 0))
    : ovSortTriggers(uiTrig);
  const alarmShown = alarmSorted.slice(0, 5);
  const alarmRest = alarmSorted.length - alarmShown.length;
  const hasCollect = qOn > 0;
  /* 配置体检：交付前最容易漏的四类；每类保留完整的目标清单，数量 > 1 时展开明细 */
  const emptyChs = chs.filter(r => !(devByCh[r.dataset.ch] || []).length);
  const noPtDevs = devs.filter(d => !(devicePoints[d] || []).length);
  const offPtDevs = devs.filter(d => (devicePoints[d] || []).some(p => p.en === false));
  const offDevs = devs.filter(devIsOffline);
  const checks = [
    {label:'无设备通道', foot:'通道下未配置设备', n: emptyChs.length,
      items: emptyChs.map(r => ({go:'ch', key:r.dataset.ch, label:ovChName(r.dataset.ch)}))},
    {label:'无测点设备', foot:'设备下未配置测点', n: noPtDevs.length,
      items: noPtDevs.map(d => ({go:'dev', key:d, label:deviceMeta[d].name}))},
    {label:'停用测点', foot:'已配置但未启用', n: ptOff,
      items: offPtDevs.map(d => ({go:'dev', key:d,
        label:deviceMeta[d].name + '（' + (devicePoints[d] || []).filter(p => p.en === false).length + ' 个停用测点）'}))},
    {label:'离线设备', foot:'当前不在线', n: devOfflineState,
      items: offDevs.map(d => ({go:'dev', key:d, label:deviceMeta[d].name}))}
  ];
  if(live){
    const hp0 = healthProblems[0];
    checks.push({
      kind:'health',
      label:'平台健康异常',
      foot: healthProblems.length === 1 && hp0
        ? (hp0.message || hp0.code || '健康检查发现的问题')
        : (healthProblems.length > 1 ? '健康检查发现的问题 · 点击查看' : '健康检查发现的问题'),
      n: healthProblems.length,
      items: healthProblems.map(p => ({
        go:'health', key:'',
        label:'[' + String(p.level || '').toUpperCase() + '] ' + (p.message || p.code || ''),
        hint: p.hint || ''
      }))
    });
  }
  /* 顶部摘要：离线设备最紧急，其次当前触发告警，再列其余配置问题 */
  const attnItems = [];
  if(checks[3].n) attnItems.push({kind:'chk', i:3, n:checks[3].n, label:'离线设备'});
  if(alarmCount) attnItems.push({kind:'alarm', n:alarmCount, label:'触发告警'});
  checks.forEach((c, i) => {
    if(i !== 3 && c.n) attnItems.push({kind:'chk', i, n:c.n, label:c.label});
  });
  const attnTotal = attnItems.reduce((n, a) => n + a.n, 0);
  const attn = $('#ovAttn');
  attn.hidden = !attnItems.length;
  ovSetHtml(attn, attnItems.length
    ? `<span class="ov-attn-title"><svg class="icon"><use href="#i-info"/></svg>待关注 ${attnTotal} 项</span>` +
      attnItems.map(a => a.kind === 'alarm'
        ? `<button type="button" class="ov-attn-chip" data-alarm="1">${escHtml(a.label)} ${a.n}</button>`
        : `<button type="button" class="ov-attn-chip" data-chk="${a.i}">${escHtml(a.label)} ${a.n}</button>`
      ).join('')
    : '');

  /* 4 项主健康指标：通道 / 设备 / 质量 / 告警；其余 4 项进紧凑次级条 */
  const fwShow = fwOn && hasCollect;
  const fwCls = fwShow
    ? (Number(ovLive.success) >= 99 ? 'good' : (Number(ovLive.success) >= 95 ? 'warn' : 'bad'))
    : '';
  const loadActive = enabledChs.length > 0 && hasCollect;
  const firstChId = enabledChs.length ? enabledChs[0].dataset.ch : '';
  const firstDevForKpi = devs.find(d => !devIsOnline(d)) || devs[0] || '';
  const qualityDev = devs.find(d => (devicePoints[d] || []).some(p =>
    p.en !== false && String(p.q || 'GOOD').toUpperCase() !== 'GOOD')) || devs[0] || '';
  let primary, secondary;
  if(live){
    /* 实时模式：通道/设备/质量/测点口径全部走与南向页一致的模型口径，
       /api/status 仅提供队列、CPU、今日告警/采集等平台级计数器，避免同一页面两套在线数打架 */
    const lvAlerts = hasLvStatus ? (lvStatus.today_alerts || 0) : null;
    const lvQueue = hasLvStatus ? (lvStatus.queue_length || 0) : null;
    const lvCollect = hasLvStatus ? (lvStatus.collect_today || 0) : null;
    const lvCpu = hasLvStatus && lvStatus.cpu_usage !== undefined ? Math.round(lvStatus.cpu_usage) : null;
    const lvMem = hasLvStatus && lvStatus.mem_usage !== undefined ? Math.round(lvStatus.mem_usage) : null;
    const lvWarnQ = hasLvStatus && lvStatus.queue_thresholds ? lvStatus.queue_thresholds.warning : null;
    const disabledChN = chs.length - enabledChs.length;
    primary = [
      {label:'运行中通道', icon:'i-channel',
        value: enabledChs.length ? (enabledChs.length - pausedEnabledChs) + ' / ' + enabledChs.length : '—', unit:'',
        foot: !enabledChs.length ? (chs.length ? '通道全部停用' : '暂无通道')
          : ((pausedEnabledChs ? '已暂停 ' + pausedEnabledChs + ' 条总线' : '全部启用总线运行中')
            + (disabledChN ? ' · ' + disabledChN + ' 个停用' : '')),
        cls: enabledChs.length ? (pausedEnabledChs ? 'warn' : 'good') : '',
        act: firstChId ? 'ch|' + firstChId : ''},
      {label:'设备在线', icon:'i-device',
        value: devTotal ? devOnline + ' / ' + devTotal : '—', unit: devTotal ? '台' : '',
        foot: devTotal ? (devOffline ? '离线 ' + devOffline + ' 台' : '全部在线') : '暂无设备',
        cls: devTotal ? (devOffline ? 'warn' : 'good') : '',
        act: firstDevForKpi ? 'dev|' + firstDevForKpi : ''},
      {label:'质量正常测点', icon:'i-driver',
        value: qOn ? qStat.GOOD + ' / ' + qOn : '—', unit: qOn ? '个' : '',
        foot: qOn ? ('存疑 ' + qStat.UNCERTAIN + ' · 异常 ' + qStat.BAD + badTopText)
          : (points ? '暂无启用测点' : '暂无测点'),
        cls: qOn ? (qRate >= 0.95 ? 'good' : (qRate >= 0.8 ? 'warn' : 'bad')) : '',
        act: qOn && qualityDev ? 'dev|' + qualityDev : ''},
      {label:'今日触发告警', icon:'i-info', value: lvAlerts == null ? '—' : String(lvAlerts), unit: lvAlerts == null ? '' : '次',
        foot: '点位阈值与报警规则触发次数',
        cls: lvAlerts == null ? '' : (lvAlerts ? 'warn' : 'good'),
        act: ''}
    ];
    secondary = [
      {label:'测点总数', icon:'i-activity', value:String(points), unit:'个',
        foot:'启用 ' + qOn + ' · 停用 ' + ptOff, cls:''},
      {label:'队列积压', icon:'i-topo', value: lvQueue == null ? '—' : String(lvQueue), unit: lvQueue == null ? '' : '条',
        foot: lvWarnQ != null ? ('预警阈值 ' + lvWarnQ + ' 条') : '待上送队列长度',
        cls: lvQueue == null ? '' : (lvWarnQ != null && lvQueue > lvWarnQ ? 'warn' : 'good')},
      {label:'今日采集次数', icon:'i-upload', value: lvCollect == null ? '—' : String(lvCollect), unit: lvCollect == null ? '' : '次',
        foot:'今日滚动累计', cls:''},
      {label:'CPU 使用率', icon:'i-driver', value: lvCpu == null ? '—' : (lvCpu + '%'), unit:'',
        foot: lvMem == null ? '内存 —' : ('内存 ' + lvMem + '%'),
        cls: lvCpu == null ? '' : (lvCpu >= 85 ? 'bad' : (lvCpu >= 70 ? 'warn' : 'good'))}
    ];
  }else{
    primary = [
      {label:'通道已连接', icon:'i-channel',
        value: enabledChs.length ? onlineCh + ' / ' + enabledChs.length : '—', unit:'',
        foot: enabledChs.length
          ? (onlineRate + '% 连接率' + (chs.length > enabledChs.length ? ' · ' + (chs.length - enabledChs.length) + ' 个停用' : ''))
          : (chs.length ? '通道全部停用' : '暂无通道'),
        cls: enabledChs.length ? (onlineRate === 100 ? 'good' : 'warn') : '',
        act: firstChId ? 'ch|' + firstChId : ''},
      {label:'设备在线', icon:'i-device',
        value: devTotal ? devOnline + ' / ' + devTotal : '—', unit: devTotal ? '台' : '',
        foot: devTotal ? (devOffline ? '离线 ' + devOffline + ' 台' : '全部在线') : '暂无设备',
        cls: devTotal ? (devOffline ? 'warn' : 'good') : '',
        act: firstDevForKpi ? 'dev|' + firstDevForKpi : ''},
      {label:'数据质量', icon:'i-driver',
        value: qOn ? qStat.GOOD + ' / ' + qOn : '—', unit: qOn ? '个' : '',
        foot: qOn ? ('不确定 ' + qStat.UNCERTAIN + ' · 坏值 ' + qStat.BAD + badTopText)
          : (points ? '暂无启用测点' : '暂无测点'),
        cls: qOn ? (qRate >= 0.95 ? 'good' : (qRate >= 0.8 ? 'warn' : 'bad')) : '',
        act: qOn && qualityDev ? 'dev|' + qualityDev : ''},
      {label:'当前触发告警', icon:'i-info', value:String(alarmCount), unit:'条',
        foot:(live && liveAlarmFailed ? '部分告警接口异常，已保留上次数据 · ' : '')
          + '界面告警 ' + uiTrig.length + ' 条 · 仅记录日志 ' + quietN + ' 条 · 24h 触发 ' + trigHits + ' 次',
        cls: (alarmErr || (live && liveAlarmFailed)) ? 'bad' : (alarmCount ? 'warn' : 'good'),
        act: alarmCount ? 'alarm' : ''}
    ];
    secondary = [
      {label:'采集测点', icon:'i-activity', value:String(points), unit:'个',
        foot:'启用 ' + qOn + ' · 停用 ' + ptOff, cls:''},
      {label:'通道负载', icon:'i-topo',
        value: loadActive ? String(maxCh.load) : '—', unit: loadActive ? '%' : '',
        foot: loadActive ? (maxChLabel + ' 最高 · 估算')
          : (enabledChs.length ? '暂无启用测点' : (chs.length ? '通道全部停用' : '暂无通道')),
        cls: loadActive ? (maxCh.load > 100 ? 'bad' : (maxCh.load > 80 ? 'warn' : 'good')) : ''},
      {label:'今日采集量', icon:'i-upload',
        value: hasCollect ? ovLive.collect : '—', unit: hasCollect ? '万' : '',
        foot: hasCollect ? ('约 ' + pps + ' 报文/秒 · 模拟') : (points ? '暂无启用测点' : '暂无测点'),
        cls:''},
      {label:'转发成功率', icon:'i-terminal',
        value: fwShow ? ovLive.success : '—', unit: fwShow ? '%' : '',
        foot: fwShow ? ('积压 ' + ovLive.fwQueue + ' 条 · 重试 ' + ovLive.fwRetry + ' 次')
          : (fwOn ? '暂无启用测点' : fwKpiFoot()),
        cls: fwCls}
    ];
  }
  ovSetHtml($('#ovKpis'), primary.map(k => `
    <div class="fp-kpi ${k.cls}${k.act ? ' link' : ''}"${k.act ? ` data-ovkpi="${escHtml(k.act)}" tabindex="0" role="link"` : ''}${
      k.act ? ` title="${k.act === 'alarm' ? '在报警配置中查看触发中的规则'
        : (k.act.indexOf('ch|') === 0 ? '点击在南向配置查看该通道' : '点击在南向配置查看该设备')}"` : ''}>
      <div class="k-label"><svg class="icon"><use href="#${k.icon}"/></svg>${k.label}</div>
      <div class="k-value">${k.value}<small>${k.unit}</small></div>
      <div class="k-foot" title="${escHtml(k.foot)}">${escHtml(k.foot)}</div>
    </div>`).join(''));
  ovSetHtml($('#ovMetrics'), secondary.map(k => `
    <div class="ov-metric ${k.cls}">
      <div class="m-label"><svg class="icon"><use href="#${k.icon}"/></svg>${k.label}</div>
      <div class="m-value">${k.value}<small>${k.unit}</small></div>
      <div class="m-foot" title="${escHtml(k.foot)}">${escHtml(k.foot)}</div>
    </div>`).join(''));
  ovSetText($('#ovStamp'), live
    ? ('数据截至 ' + ovNowText() + ' · 实时')
    : ('数据截至 ' + ovNowText() + ' · 30 秒自动刷新'));
  const demoBadge = $('#ovDemoBadge');
  if(demoBadge) demoBadge.hidden = live;
  renderOvTrend();

  /* 8 色色板：相近色（紫 / 靛、翠 / 青）刻意隔开，避免相邻协议条难以区分 */
  const colors = ['#2563EB', '#0EA5E9', '#8B5CF6', '#F59E0B', '#10B981', '#F43F5E', '#6366F1', '#14B8A6'];
  /* 协议按测点数从多到少：协议少时第一行就是主力，不用再扫一遍 */
  const protoEntries = Object.entries(protoStat).sort((a, b) => b[1].points - a[1].points);
  const protoTotal = protoEntries.reduce((n, e) => n + e[1].points, 0);
  const protoHtml = protoEntries.length ? protoEntries.map(([k, o], i) => {
    const pct = protoTotal ? (o.points / protoTotal * 100) : 0;
    const cycles = Array.from(o.cycles).sort((a, b) => a - b);
    const cycTitle = cycles.length > 2 ? cycles.map(c => c + ' ms').join(' / ') : '';
    return `
    <div class="fp-bar-row ov-proto-row">
      <span>${escHtml(k)}</span>
      <div class="ov-proto-main">
        <div class="fp-bar-track"><div class="fp-bar-fill" data-w="${pct.toFixed(1)}%" data-bg="${colors[i % colors.length]}"></div></div>
        <div class="ov-proto-meta"${cycTitle ? ` title="${escHtml(cycTitle)}"` : ''}>设备 ${o.devs} · 在线 ${o.online} · ${ovCycleText(o.cycles)} · 占比 ${pct.toFixed(0)}%</div>
      </div>
      <span class="num">${o.points}</span>
    </div>`;
  }).join('') : '<div class="fp-empty">暂无可统计的测点</div>';
  if(ovSetHtml($('#ovProtoBars'), protoHtml)) gwHydrateStyles($('#ovProtoBars'));
  /* 只有一个协议时分布条没有对比意义，单独一行拉伸会显得空旷：
     隐藏协议分布卡，让采集量趋势占满整行（多协议时恢复正常两列） */
  const ovRowTop = document.querySelector('.fp[data-fp="overview"] .ov-row-top');
  const singleProto = protoEntries.length <= 1;
  if(ovRowTop) ovRowTop.classList.toggle('ov-single-proto', singleProto);
  const protoCard = ovRowTop ? ovRowTop.querySelector('.ov-proto-card') : null;
  if(protoCard) protoCard.hidden = singleProto;
  /* 通道状态：live 优先用后端 /api/health/report 的 buses 统计判定每个通道连接状态；
     无后端统计时回退前端运行态。通道名称 / 协议 / 物理口从 channelConfigs 取。 */
  const chBusDisplayKey = chId => {
    const c = channelConfigs[chId] || {};
    if(c.mode === 'network' && c.network && c.network.ip && c.network.port) return c.network.ip + ':' + c.network.port;
    return chId;
  };
  /* 健康记录同时按 port_name（= 通道 key）与展示名建索引：
     网络总线展示名可能带 query / 地址，仅按展示名会查不到，通道状态被误判成「待采样」。
     bus-load 条目没有 total_reads / online_devices，不能冒充健康记录（否则状态与悬浮提示错乱）。 */
  const healthBusMap = new Map();
  ((ovCache.health && Array.isArray(ovCache.health.buses)) ? ovCache.health.buses : []).forEach(b => {
    if(!b) return;
    const portKey = String(b.port_name || '');
    const busKey = String(b.bus || '');
    if(portKey && !healthBusMap.has(portKey)) healthBusMap.set(portKey, b);
    if(busKey && !healthBusMap.has(busKey)) healthBusMap.set(busKey, b);
  });
  const chHealthEntry = chId => live
    ? (healthBusMap.get(chId) || healthBusMap.get(chBusDisplayKey(chId)) || null)
    : null;
  const chHealthState = row => {
    const chId = row.dataset.ch;
    const entry = chHealthEntry(chId);
    if(entry){
      const reads = Number(entry.total_reads) || 0;
      if(reads > 0) return Number(entry.online_devices) > 0 ? 'connected' : 'offline';
      return 'waiting';
    }
    return chIsOffline(row) ? 'offline' : 'connected';
  };
  const chRows = chs.map(row => {
    const chId = row.dataset.ch;
    const c = channelConfigs[chId] || {};
    const name = escHtml(ovChName(chId));
    const port = escHtml(ovChPort(chId, row));
    const devs = devByCh[chId] || [];
    const proto = escHtml(c.proto || devs[0]?.meta.protoName || devs[0]?.meta.drv || '—');
    /* 设备多时只显示首个 + 总数，完整清单放 title，避免单元格把行高撑开 */
    const devNames = devs.map(d => escHtml(d.meta.name.replace(/^设备\s*\d+\s*·\s*/, '')));
    const devTxt = devNames.length <= 2 ? devNames.join('、') : (devNames[0] + ' 等 ' + devNames.length + ' 台');
    const ptCount = devs.reduce((s, d) => s + (devicePoints[d.key] || []).length, 0);
    const activeCh = chEnabled(row);
    /* live：优先使用后端 /api/diagnostics/bus-load 的 utilization（%）；无采样时显示「—」，不用前端估算冒充实测 */
    const busLoad = live
      ? (busLoadMap.get(chBusDisplayKey(chId)) || busLoadMap.get(chId) || null)
      : null;
    const load = activeCh
      ? (live
          ? (busLoad && busLoad.utilization !== null && busLoad.utilization !== undefined ? Math.round(Number(busLoad.utilization)) : null)
          : chLoad(chId))
      : null;
    /* 负载 > 100% 表示这一轮扫不完，直接标红 */
    const loadCell = load === null
      ? `<span class="gw-muted" title="${activeCh && live ? '后端尚未产生该总线负载采样（/api/diagnostics/bus-load）' : '通道已停用，未参与轮询'}">—</span>`
      : (load > 100
        ? `<span class="tag rw" title="${live ? '后端总线利用率 utilization（%）' : '按启用测点数 × 单点耗时 ÷ 采集周期估算'}，已超出采集周期">${load}%</span>`
        : (load + '%'));
    const offDev = devs.filter(d => !devIsOnline(d.key)).length;
    const devCell = devs.length
      ? `<div class="ov-ch-devs">${devTxt}</div><span class="tag ov-ch-devtag ${offDev ? 'rw' : 'en-on'}">${devs.length - offDev}/${devs.length} 在线</span>`
      : '—';
    const hState = chHealthState(row);
    const healthTip = live && chHealthEntry(chId)
      ? ` title="成功率 ${chHealthEntry(chId).success_rate === null || chHealthEntry(chId).success_rate === undefined ? '—' : String(chHealthEntry(chId).success_rate) + '%'} · 在线设备 ${chHealthEntry(chId).online_devices}/${chHealthEntry(chId).total_devices}"`
      : '';
    const status = !activeCh
      ? '<span class="tag">已停用</span>'
      : (live
          ? (hState === 'connected'
              ? `<span class="tag en-on"${healthTip}>已连接</span>`
              : (hState === 'offline'
                  ? `<span class="tag rw"${healthTip}>离线</span>`
                  : `<span class="tag"${healthTip}>待采样</span>`))
          : (chIsOffline(row) ? '<span class="tag rw">断开</span>' : '<span class="tag en-on">已连接</span>'));
    return `<tr data-ch="${escHtml(chId)}" tabindex="0" role="link" title="点击在南向配置查看该通道">
      <td><div class="ov-ch-name">${name}</div><span class="tag ov-ch-addr" title="${port}">${port || '—'}</span></td>
      <td>${proto}</td><td${devs.length > 2 ? ` title="${devNames.join('、')}"` : ''}>${devCell}</td><td class="num">${ptCount}</td>
      <td class="num">${loadCell}</td>
      <td>${status}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6"><div class="fp-empty">当前没有已配置的通道</div></td></tr>';
  ovSetHtml($('#ovChRows'), chRows);
  const disabledChN = chs.length - enabledChs.length;
  const shownOnlineCh = live
    ? enabledChs.filter(r => chHealthState(r) === 'connected').length
    : onlineCh;
  ovSetText($('#ovChHint'), !chs.length ? '暂无通道'
    : (!enabledChs.length ? chs.length + ' 个通道 · 全部停用'
      : chs.length + ' 个通道' + (disabledChN ? ' · ' + disabledChN + ' 个停用' : '')
        + ' · ' + shownOnlineCh + '/' + enabledChs.length + ' 已连接 · 点击行查看'));
  const alarmTime = t => {
    if(!live) return '24 小时内 ' + (t.hits || 0) + ' 次';
    const ts = Number(t.triggered_at || 0);
    if(!(ts > 0)) return '触发中';
    const d = new Date(ts), p = n => String(n).padStart(2, '0');
    return '触发于 ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };
  const alarmVal = t => {
    if(t.r.cond === 'offline') return '离线';
    if(t.value === null || t.value === undefined || !isFinite(Number(t.value))) return '';
    return String(t.value) + (t.unit ? ' ' + t.unit : '');
  };
  const emptyAlarm = live
    ? (liveAlarmFailed
        ? '<div class="fp-empty ov-alarm-empty"><b>告警数据加载失败</b><span>告警接口暂不可用，请稍后重试</span><button type="button" class="ov-link-btn" data-ov-retry="1">重试</button></div>'
        : (alarmRules.length
          ? '<div class="fp-empty ov-alarm-empty"><b>当前没有触发中的告警</b><span>已启用 ' + alarmRules.filter(r => r.en !== '0').length + ' 条规则，监控对象均在正常范围</span></div>'
          : '<div class="fp-empty ov-alarm-empty"><b>当前没有触发中的告警</b><span>尚未配置报警规则，可前往「报警配置」新增</span></div>'))
    : '<div class="fp-empty">当前没有界面告警' + (quietN ? '（另有 ' + quietN + ' 条规则仅记录日志）' : '') + '</div>';
  ovSetHtml($('#ovAlarms'), alarmShown.length ? alarmShown.map(t => {
    const lv = t.r.level === 'error' ? 'error' : (t.r.level === 'warn' ? 'warn' : 'info');
    const valTxt = alarmVal(t);
    return `
    <div class="fp-item lv-${lv} link"${t.r.id ? ` data-rule="${escHtml(t.r.id)}"` : ''} tabindex="0" role="link" title="点击查看该条报警规则">
      <span class="lvl"></span>
      <div class="t-main">
        <div class="t-title">${escHtml(t.r.name)}${valTxt ? `<span class="ov-alarm-val">${escHtml(valTxt)}</span>` : ''}</div>
        <div class="t-sub">${escHtml(typeof alarmRuleText === 'function' ? alarmRuleText(t.r) : '')}</div>
      </div>
      <span class="t-time">${escHtml(alarmTime(t))}</span>
    </div>`;
  }).join('') : emptyAlarm);
  ovSetText($('#ovAlarmsHint'), live
    ? ('实时判定 · 当前触发 ' + alarmCount + ' 条' + (liveAlarmFailed ? ' · 部分接口异常，保留上次数据' : ''))
    : ('界面告警 ' + uiTrig.length + ' 条' + (quietN ? ' · 仅记录日志 ' + quietN + ' 条' : '') + ' · 模拟采样'));
  const note = $('#ovAlarmsNote');
  note.hidden = alarmRest <= 0;
  ovSetText(note, alarmRest > 0
    ? '仅显示前 5 条，另有 ' + alarmRest + ' 条' + (live ? '当前告警' : '界面告警') + '；点「查看全部」可到报警配置筛选触发中的规则'
    : '');
  const more = $('#ovAlarmMore');
  more.hidden = !alarmSorted.length;
  more.title = '在报警配置中查看 ' + alarmSorted.length + ' 条' + (live ? '当前触发' : '触发中') + '的规则';
  ovSetText(more, '查看全部');
  /* 配置体检：0 项不再渲染成链接；数量 > 1 时点击展开全部目标 */
  ovSetHtml($('#ovChecks'), checks.map((c, i) => {
    const actionable = c.n > 0;
    const tip = c.kind === 'health'
      ? (c.n ? c.items.map(it => it.label + (it.hint ? '\n' + it.hint : '')).join('\n') + '\n点击查看详情' : '平台健康检查通过')
      : (actionable ? (c.items.length > 1 ? '点击查看 ' + c.n + ' 项' : '点击前往处理') : '无此类问题');
    return `
    <div class="fp-kpi ${actionable ? 'link warn' : 'good'}"${actionable ? ` data-chk="${i}" tabindex="0" role="link"` : ''}${c.kind ? ` data-kind="${c.kind}"` : ''}
         title="${escHtml(tip)}">
      <div class="k-label">${escHtml(c.label)}</div>
      <div class="k-value">${c.n}<small>项</small></div>
      <div class="k-foot">${escHtml(c.foot)}</div>
    </div>`;
  }).join(''));
  const chkBad = checks.filter(c => c.n > 0).length;
  ovSetText($('#ovChkHint'), chkBad ? (chkBad + ' 类待处理 · 点击查看') : '全部通过');
  /* 自动刷新时保留用户已展开的体检明细，不再每次轮询都把明细收起 */
  const prevOpen = ovCheckOpen;
  ovCheckData = checks;
  const chkDetail = $('#ovChkDetail');
  if(prevOpen >= 0 && checks[prevOpen] && checks[prevOpen].n){
    ovCheckOpen = prevOpen;
    ovRenderCheckDetail();
  }else{
    ovCheckOpen = -1;
    if(chkDetail){
      chkDetail.hidden = true;
      if(chkDetail.innerHTML){ chkDetail.innerHTML = ''; chkDetail._gwHtml = ''; }
    }
  }
  /* 渲染收尾：同步一次报警事件（状态机去重），动作含「界面告警」的规则触发时弹提醒并写日志 */
  if(typeof alarmSyncEvents === 'function') alarmSyncEvents();
}

/** 概览 KPI「转发成功率」脚注：取当前第一个启用目标的协议与名称（转发配置页改协议后概览同步） */
function fwKpiFoot(){
  if(typeof fwTargets === 'undefined') return '暂无启用目标 · 模拟';
  const t = fwTargets.find(x => x.on);
  return (t ? t.proto + ' ' + t.name : '暂无启用目标') + ' · 模拟';
}

/* 布局 / 窗口变化时按新宽度重绘趋势图：viewBox 等比放大会让字号与线宽失真。
   只在宽度变化超过 8px 时重绘，避免滚动条与亚像素抖动引发无意义渲染。 */
if(typeof ResizeObserver !== 'undefined'){
  let ovChartW = 0;
  new ResizeObserver(entries => {
    const w = Math.round(entries[0].contentRect.width);
    if(!w || Math.abs(w - ovChartW) < 8) return;
    ovChartW = w;
    renderOvTrend();
  }).observe($('#ovTrend'));
}

/* 概览跳转：告警项 → 报警配置页并选中对应规则；通道行 → 工作台并选中该通道。
   容器只绑定一次（renderOverview 只替换内部内容），键盘 Enter / Space 等价点击。 */
function ovActivate(e){
  if(e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
  if(e.type === 'keydown') e.preventDefault();
  if(e.target.closest('[data-ov-retry]')){ ovRefresh(); return; }
  const kpi = e.target.closest('#ovKpis [data-ovkpi]');
  if(kpi){ ovOpenPrimary(kpi.dataset.ovkpi); return; }
  const alarm = e.target.closest('#ovAlarms [data-rule]');
  if(alarm){
    if(typeof alarmJumpTo === 'function') alarmJumpTo(alarm.dataset.rule);
    else switchPage('alarm');
    return;
  }
  const tr = e.target.closest('#ovChRows tr[data-ch]');
  if(tr){
    switchPage('workbench');
    const row = $$('#tree .tree-row.ch').find(r => r.dataset.ch === tr.dataset.ch);
    if(row){
      row.click();
      row.focus({preventScroll:true});
      row.scrollIntoView({block:'nearest'});
    }
    return;
  }
  /* 配置体检：0 项不进入这里；多项由 ovOpenCheck 展开完整清单 */
  const chk = e.target.closest('#ovChecks [data-chk]');
  if(chk) ovOpenCheck(Number(chk.dataset.chk));
}
function ovOpenPrimary(act){
  if(!act) return;
  if(act === 'alarm'){ ovOpenAllAlarms(); return; }
  const p = act.split('|');
  if(p[0] === 'ch' || p[0] === 'dev') ovGoCheckItem({go:p[0], key:p[1]});
}
['#ovKpis', '#ovAlarms', '#ovChRows', '#ovChecks'].forEach(sel => {
  const el = $(sel);
  el.addEventListener('click', ovActivate);
  el.addEventListener('keydown', ovActivate);
});

/* 配置体检多项明细 */
function ovCloseCheckDetail(focusBack){
  const i = ovCheckOpen;
  ovCheckOpen = -1;
  const box = $('#ovChkDetail');
  if(box){ box.hidden = true; box.innerHTML = ''; }
  if(focusBack && i >= 0){
    const card = $(`#ovChecks [data-chk="${i}"]`);
    if(card) card.focus({preventScroll:true});
  }
}
function ovRenderCheckDetail(){
  const box = $('#ovChkDetail');
  if(!box) return;
  const c = ovCheckData[ovCheckOpen];
  if(!c || !c.n || (c.items.length <= 1 && c.kind !== 'health')){ box.hidden = true; box.innerHTML = ''; return; }
  const isHealth = c.kind === 'health';
  ovSetHtml(box, `<div class="ov-chk-detail-head"><span>${escHtml(c.label)} · ${c.n} 项</span><button type="button" class="ov-link-btn" data-chk-close>收起</button></div><div class="ov-chk-detail-list${isHealth ? ' is-health' : ''}">` +
    c.items.map((it, i) => isHealth
      ? `<div class="ov-chk-item ov-chk-health"><b>${escHtml(it.label)}</b>${it.hint ? `<span>${escHtml(it.hint)}</span>` : ''}</div>`
      : `<button type="button" class="ov-chk-item" data-chk-item="${i}">${escHtml(it.label)}</button>`).join('') +
    '</div>');
  box.hidden = false;
}
function ovGoCheckItem(it){
  if(!it || !it.key) return;
  switchPage('workbench');
  const row = it.go === 'ch'
    ? $$('#tree .tree-row.ch').find(r => r.dataset.ch === it.key)
    : $$('#tree .tree-row.dev').find(r => r.dataset.dev === it.key);
  if(row){
    row.click();
    row.focus({preventScroll:true});
    row.scrollIntoView({block:'nearest'});
  }
}
function ovOpenCheck(i){
  const c = ovCheckData[i];
  if(!c || !c.n) return;
  if(c.items.length <= 1 && c.kind !== 'health'){ if(c.items[0]) ovGoCheckItem(c.items[0]); return; }
  if(ovCheckOpen === i){ ovCloseCheckDetail(true); return; }
  ovCheckOpen = i;
  ovRenderCheckDetail();
  const box = $('#ovChkDetail');
  if(box && !box.hidden) box.scrollIntoView({block:'nearest'});
  const first = $('#ovChkDetail [data-chk-item]');
  if(first) first.focus({preventScroll:true});
}
function ovOpenAllAlarms(){
  const live = typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
  const snap = (live && GwLiveBridge.getAlarmSnapshot) ? GwLiveBridge.getAlarmSnapshot() : null;
  const liveRows = live ? ovLiveCurrentFromSnap(snap) : null;
  const sorted = ovSortTriggers(liveRows || alarmTriggerList());
  if(!sorted.length) return;
  if(typeof alarmJumpTo === 'function') alarmJumpTo(sorted[0].r.id, {status:'trig'});
  else switchPage('alarm');
}

const ovAttnEl = $('#ovAttn');
if(ovAttnEl){
  ovAttnEl.addEventListener('click', e => {
    if(e.target.closest('[data-alarm]')){ ovOpenAllAlarms(); return; }
    const ck = e.target.closest('[data-chk]');
    if(ck) ovOpenCheck(Number(ck.dataset.chk));
  });
}
const ovChkDetailEl = $('#ovChkDetail');
if(ovChkDetailEl){
  ovChkDetailEl.addEventListener('click', e => {
    if(e.target.closest('[data-chk-close]')){ ovCloseCheckDetail(true); return; }
    const b = e.target.closest('[data-chk-item]');
    if(b){
      const c = ovCheckData[ovCheckOpen];
      const it = c && c.items[Number(b.dataset.chkItem)];
      if(it) ovGoCheckItem(it);
    }
  });
  ovChkDetailEl.addEventListener('keydown', e => {
    if(e.key === 'Escape'){ e.preventDefault(); ovCloseCheckDetail(true); }
  });
}
const ovAlarmMoreEl = $('#ovAlarmMore');
if(ovAlarmMoreEl) ovAlarmMoreEl.addEventListener('click', ovOpenAllAlarms);
const ovTrendEl = $('#ovTrend');
if(ovTrendEl){
  ovTrendEl.addEventListener('click', e => {
    if(e.target.closest('[data-ov-retry]')) ovRefresh();
  });
}
const ovTrendMoreEl = $('#ovTrendMore');
if(ovTrendMoreEl) ovTrendMoreEl.addEventListener('click', () => switchPage('history'));
const ovTrendRangeEl = $('#ovTrendRange');
if(ovTrendRangeEl){
  ovTrendRangeEl.addEventListener('click', e => {
    const b = e.target.closest('button[data-h]');
    if(!b) return;
    const h = Number(b.dataset.h);
    if(!OV_TREND_RANGES.includes(h) || h === ovTrendRange) return;
    ovTrendRange = h;
    renderOvTrend();
  });
}

/* 自动刷新期间用户正在键盘聚焦 / 悬停交互项时不重绘，避免焦点被替换或悬停提示消失 */
function ovUserInteracting(){
  const ae = document.activeElement;
  if(ae && ae.closest && ae.closest('#ovKpis,#ovAttn,#ovChRows,#ovAlarms,#ovChecks,#ovChkDetail,#ovAlarmMore')){
    return true;
  }
  return $$('#ovKpis .fp-kpi.link,#ovAttn button,#ovChRows tr[data-ch],#ovAlarms .fp-item,#ovChecks [data-chk],#ovChkDetail button,#ovAlarmMore')
    .some(el => el.matches(':hover'));
}
/* 概览自动刷新：仅在停留在概览页且标签页可见时，每 30 秒重新采样并渲染。
   不弹提示（避免打断阅读），切到其它页后自然暂停；手动「刷新」仍即时且带提示。 */
function ovAutoTick(){
  if(typeof runtime !== 'undefined' && runtime.refresh === false) return;
  if(document.visibilityState !== 'visible') return;
  if(curPage !== 'overview') return;
  if(ovUserInteracting()) return;
  ovSample();
  renderOverview();
}
setInterval(ovAutoTick, 30000);
