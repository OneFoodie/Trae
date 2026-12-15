(function () {
  var style = getComputedStyle(document.documentElement);
  function cssVar(name, fallback) {
    var value = style.getPropertyValue(name).trim();
    return value || fallback;
  }

  var accent = cssVar('--accent', '#4f46e5');
  var accent2 = cssVar('--accent2', '#0ea5e9');
  var ink = cssVar('--ink', '#182033');
  var muted = cssVar('--muted', '#5f6b86');
  var rule = cssVar('--rule', 'rgba(79,70,229,0.14)');
  var bg2 = cssVar('--bg-solid', '#ffffff');
  var chart = [
    cssVar('--chart-1', accent),
    cssVar('--chart-2', accent2),
    cssVar('--chart-3', '#94a3b8'),
    cssVar('--chart-4', '#7c3aed'),
    cssVar('--chart-5', '#14b8a6'),
  ];

  // --- Mermaid: structure diagrams ---
  if (window.mermaid) {
    window.mermaid.initialize({
      startOnLoad: false,
      theme: 'base',
      securityLevel: 'loose',
      fontFamily: "'IBM Plex Mono', 'Segoe UI', monospace",
      themeVariables: {
        background: bg2,
        primaryColor: bg2,
        primaryTextColor: ink,
        primaryBorderColor: accent,
        lineColor: muted,
        secondaryColor: 'rgba(79,70,229,0.08)',
        tertiaryColor: 'rgba(14,165,233,0.08)',
        fontFamily: "'IBM Plex Mono', 'Segoe UI', monospace",
        fontSize: '13px',
        clusterBkg: 'rgba(79,70,229,0.045)',
        clusterBorder: 'rgba(79,70,229,0.25)',
        edgeLabelBackground: bg2,
        actorBkg: bg2,
        actorBorder: accent,
        actorTextColor: ink,
        signalColor: muted,
        signalTextColor: ink,
        labelBoxBkgColor: bg2,
        labelBoxBorderColor: 'rgba(79,70,229,0.25)',
        labelTextColor: ink,
        noteBkgColor: 'rgba(14,165,233,0.08)',
        noteBorderColor: 'rgba(14,165,233,0.35)',
        noteTextColor: ink,
      },
    });
    var runMermaid = function () {
      window.mermaid
        .run({ querySelector: '.mermaid' })
        .catch(function (err) {
          console.error('[ddd-doc] mermaid render failed:', err);
        });
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', runMermaid);
    } else {
      runMermaid();
    }
  }

  // --- ECharts: layer distribution ---
  var chartEl = document.getElementById('chart-layer-distribution');
  if (chartEl && window.echarts) {
    var chartInstance = window.echarts.init(chartEl, null, { renderer: 'svg' });
    var contexts = [
      'Desktop Server',
      'Agent Runtime',
      'Tools',
      'Sandbox',
      'Gateway',
      'Patch',
      'Indexer',
      'Context',
      'Evals',
    ];
    var layers = ['domain', 'application', 'infrastructure', 'composition', 'interfaces'];
    var matrix = {
      'Desktop Server': [7, 5, 6, 0, 9],
      'Agent Runtime': [7, 4, 9, 1, 0],
      Tools: [2, 16, 1, 0, 0],
      Sandbox: [5, 0, 8, 1, 0],
      Gateway: [5, 2, 5, 0, 0],
      Patch: [5, 2, 2, 1, 0],
      Indexer: [1, 0, 4, 0, 0],
      Context: [1, 2, 0, 0, 0],
      Evals: [1, 0, 1, 0, 0],
    };
    var series = layers.map(function (layerName, index) {
      return {
        name: layerName,
        type: 'bar',
        stack: 'total',
        barWidth: 16,
        emphasis: { focus: 'series' },
        itemStyle: {
          color: chart[index],
          borderRadius: index === 0 ? [4, 0, 0, 4] : index === layers.length - 1 ? [0, 4, 4, 0] : 0,
        },
        data: contexts.map(function (ctx) {
          return matrix[ctx][index];
        }),
      };
    });

    chartInstance.setOption({
      animation: false,
      color: chart,
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        appendToBody: true,
        backgroundColor: bg2,
        borderColor: rule,
        textStyle: { color: ink, fontFamily: "'IBM Plex Mono', monospace", fontSize: 12 },
      },
      legend: {
        top: 0,
        left: 'center',
        itemWidth: 10,
        itemHeight: 10,
        itemGap: 16,
        textStyle: { color: muted, fontSize: 11, fontFamily: "'IBM Plex Mono', monospace" },
        data: layers,
      },
      grid: { left: 8, right: 28, top: 42, bottom: 12, containLabel: true },
      xAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { color: muted, fontSize: 11, fontFamily: "'IBM Plex Mono', monospace" },
        axisLine: { lineStyle: { color: rule } },
        splitLine: { lineStyle: { color: rule, type: 'dashed' } },
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: contexts,
        axisLabel: { color: ink, fontSize: 12, fontFamily: "'IBM Plex Mono', monospace" },
        axisLine: { lineStyle: { color: rule } },
        axisTick: { show: false },
      },
      series: series,
    });
    window.addEventListener('resize', function () {
      chartInstance.resize();
    });
  }

  // --- Reading progress bar ---
  var bar = document.getElementById('progressBar');
  if (bar) {
    var updateProgress = function () {
      var doc = document.documentElement;
      var max = doc.scrollHeight - doc.clientHeight;
      var ratio = max > 0 ? Math.min(1, Math.max(0, doc.scrollTop / max)) : 0;
      bar.style.width = (ratio * 100).toFixed(1) + '%';
    };
    window.addEventListener('scroll', updateProgress, { passive: true });
    window.addEventListener('resize', updateProgress);
    updateProgress();
  }
})();
