(function () {
  "use strict";

  const PROCESS_COLORS = [
    "#38bdf8", "#a78bfa", "#34d399", "#fbbf24",
    "#f472b6", "#fb7185", "#2dd4bf", "#60a5fa",
    "#c084fc", "#facc15", "#4ade80", "#fb923c"
  ];

  const ALGO_META = [
    {
      key: "worst_fit",
      title: "a) Worst Fit",
      rule: "Allocates into the largest available hole (maximizes leftover)",
      tag: "Max Leftover"
    },
    {
      key: "best_fit",
      title: "b) Best Fit",
      rule: "Allocates into the smallest hole that fits (minimizes waste)",
      tag: "Min Leftover"
    },
    {
      key: "first_fit",
      title: "c) First Fit",
      rule: "Allocates into the first hole large enough from the start",
      tag: "First Match"
    }
  ];

  const state = {
    mode: "fixed",
    view: "all",
    simData: null,
    frames: [],
    frameIdx: -1,
    playing: false,
    timer: null,
    speed: 1.0
  };

  // DOM Elements
  const blocksInput = document.getElementById("blocksInput");
  const processesInput = document.getElementById("processesInput");
  const blocksPreview = document.getElementById("blocksPreview");
  const processesPreview = document.getElementById("processesPreview");
  const engineBadge = document.getElementById("engineBadge");
  const modeBadge = document.getElementById("modeBadge");
  const summaryModeNote = document.getElementById("summaryModeNote");
  const processQueueStrip = document.getElementById("processQueueStrip");
  const algoGrid = document.getElementById("algoGrid");
  const summaryBody = document.getElementById("summaryBody");
  const timelineStatus = document.getElementById("timelineStatus");

  const runBtn = document.getElementById("runBtn");
  const playPauseBtn = document.getElementById("playPauseBtn");
  const prevBtn = document.getElementById("prevBtn");
  const nextBtn = document.getElementById("nextBtn");
  const resetBtn = document.getElementById("resetBtn");
  const speedSlider = document.getElementById("speedSlider");
  const speedLabel = document.getElementById("speedLabel");

  function parseList(str, maxCount) {
    return str
      .split(/[\s,]+/)
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0)
      .slice(0, maxCount);
  }

  function renderChipPreviews() {
    const blocks = parseList(blocksInput.value, 32);
    const procs = parseList(processesInput.value, 32);

    blocksPreview.innerHTML = blocks
      .map((b, i) => `<span class="mini-chip">B${i + 1}: ${b} KB</span>`)
      .join("");

    processesPreview.innerHTML = procs
      .map(
        (p, i) =>
          `<span class="mini-chip" style="border-color:${PROCESS_COLORS[i % PROCESS_COLORS.length]}55;color:#e2e8f0;">P${i + 1}: ${p} KB</span>`
      )
      .join("");
  }

  async function checkEngineHealth() {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error("Health check failed");
      const data = await res.json();
      engineBadge.textContent = `● Connected: ${data.engine || "C Engine"}`;
      engineBadge.className = "badge badge-online";
    } catch (_err) {
      engineBadge.textContent = "● Offline Preview Mode";
      engineBadge.className = "badge badge-offline";
    }
  }

  // Deterministic timeline frames built from C backend trace
  function buildAnimationFrames(simData) {
    const frames = [];
    const results = simData.results;
    const keys = ["worst_fit", "best_fit", "first_fit"];
    const procCount = simData.processes.length;

    // Frame 0: initial empty memory state
    frames.push({
      type: "init",
      processIdx: -1,
      scanStep: -1,
      label: "Initial Memory Layout"
    });

    for (let p = 0; p < procCount; p++) {
      let maxScans = 0;
      for (const k of keys) {
        const st = results[k].steps[p];
        if (st && st.inspections.length > maxScans) {
          maxScans = st.inspections.length;
        }
      }

      // Scanning frames for process p
      for (let s = 0; s < maxScans; s++) {
        frames.push({
          type: "scan",
          processIdx: p,
          scanStep: s,
          label: `P${p + 1} (${simData.processes[p]} KB) • Scanning block ${s + 1}/${maxScans}`
        });
      }

      // Commit / allocation frame for process p
      frames.push({
        type: "commit",
        processIdx: p,
        scanStep: maxScans,
        label: `P${p + 1} (${simData.processes[p]} KB) • Allocation Decision`
      });
    }

    return frames;
  }

  function getAlgoSnapshotAtFrame(algoResult, frame) {
    if (!frame || frame.type === "init") {
      return {
        segments: algoResult.initialSegments,
        activeScanSegIdx: -1,
        scanStatusMap: {},
        chosenSegIdx: -1,
        narration: "Waiting to start simulation…",
        narrationClass: "",
        completedUpTo: -1,
        metrics: {
          allocated: 0,
          totalMem: algoResult.totalMemory,
          usedMem: 0,
          internalFrag: 0,
          freeMem: algoResult.totalMemory,
          scans: 0
        }
      };
    }

    const p = frame.processIdx;
    const prevStep = p > 0 ? algoResult.steps[p - 1] : null;
    const curStep = algoResult.steps[p];

    let totalScansSoFar = 0;
    for (let i = 0; i < p; i++) {
      totalScansSoFar += algoResult.steps[i].scansCount;
    }

    if (frame.type === "scan") {
      const preSegments = prevStep ? prevStep.afterSegments : algoResult.initialSegments;
      const insCount = Math.min(frame.scanStep + 1, curStep.inspections.length);
      const scanStatusMap = {};
      let activeScanSegIdx = -1;
      let narration = "";

      for (let i = 0; i < insCount; i++) {
        const ins = curStep.inspections[i];
        scanStatusMap[ins.segIdx] = ins;
        activeScanSegIdx = ins.segIdx;
      }

      const lastIns = curStep.inspections[insCount - 1];
      if (lastIns) {
        if (lastIns.status === "occupied") {
          narration = `Checking B${lastIns.blockId} (${lastIns.segSize} KB): already occupied.`;
        } else if (lastIns.status === "too_small") {
          narration = `Checking B${lastIns.blockId} (${lastIns.segSize} KB): too small for P${p + 1} (${curStep.processSize} KB).`;
        } else {
          narration = `Checking B${lastIns.blockId} (${lastIns.segSize} KB): fits! Leftover = ${lastIns.leftover} KB.`;
        }
      }

      return {
        segments: preSegments,
        activeScanSegIdx,
        scanStatusMap,
        chosenSegIdx: -1,
        narration,
        narrationClass: "",
        completedUpTo: p - 1,
        metrics: {
          allocated: prevStep ? prevStep.allocatedProcesses : 0,
          totalMem: algoResult.totalMemory,
          usedMem: prevStep ? prevStep.totalAllocatedMem : 0,
          internalFrag: prevStep ? prevStep.totalInternalFrag : 0,
          freeMem: prevStep ? prevStep.totalFreeMem : algoResult.totalMemory,
          scans: totalScansSoFar + insCount
        }
      };
    }

    // Commit frame
    let narration = "";
    let narrationClass = "success";
    if (curStep.allocated) {
      const waste = algoResult.mode === "fixed"
        ? (curStep.inspections.find((x) => x.segIdx === curStep.chosenSegIdx)?.leftover ?? 0)
        : 0;
      const modeDetail = algoResult.mode === "fixed"
        ? `Internal Frag: ${waste} KB`
        : `Remaining hole split cleanly`;
      narration = `Allocated P${p + 1} (${curStep.processSize} KB) → Block B${curStep.chosenBlockId}. ${modeDetail}.`;
    } else {
      narration = `Failed to allocate P${p + 1} (${curStep.processSize} KB): no contiguous free block large enough.`;
      narrationClass = "warn";
    }

    return {
      segments: curStep.afterSegments,
      activeScanSegIdx: -1,
      scanStatusMap: {},
      chosenSegIdx: curStep.allocated ? curStep.chosenSegIdx : -1,
      narration,
      narrationClass,
      completedUpTo: p,
      metrics: {
        allocated: curStep.allocatedProcesses,
        totalMem: algoResult.totalMemory,
        usedMem: curStep.totalAllocatedMem,
        internalFrag: curStep.totalInternalFrag,
        freeMem: curStep.totalFreeMem,
        scans: totalScansSoFar + curStep.scansCount
      }
    };
  }

  function renderProcessQueue(simData, frame) {
    const activeP = frame ? frame.processIdx : -1;
    const isCommit = frame && frame.type === "commit";
    const procs = simData.processes;
    const firstKey = state.view === "all" ? "worst_fit" : state.view;
    const refAlgo = simData.results[firstKey];

    processQueueStrip.innerHTML = procs
      .map((size, idx) => {
        const color = PROCESS_COLORS[idx % PROCESS_COLORS.length];
        const isActive = idx === activeP;
        const isDone = idx < activeP || (idx === activeP && isCommit);
        let statusTag = "Pending";
        if (isActive && !isCommit) {
          statusTag = "⚡ Scanning";
        } else if (isDone && refAlgo && refAlgo.steps[idx]) {
          if (state.view === "all") {
            statusTag = "Processed";
          } else {
            statusTag = refAlgo.steps[idx].allocated ? "✓ Allocated" : "✕ Waiting";
          }
        }
        return `
          <div class="proc-pill ${isActive ? "active" : ""} ${isDone ? "done" : ""}">
            <span class="proc-color" style="background:${color}"></span>
            <span><strong>P${idx + 1}</strong>: ${size} KB</span>
            <span class="hint">${statusTag}</span>
          </div>
        `;
      })
      .join("");
  }

  function renderAlgorithmCards(simData, frame) {
    const visibleAlgos =
      state.view === "all"
        ? ALGO_META
        : ALGO_META.filter((a) => a.key === state.view);

    algoGrid.className = visibleAlgos.length === 1 ? "algo-grid single" : "algo-grid";

    const maxSegSize = Math.max(...simData.blocks, 1);

    algoGrid.innerHTML = visibleAlgos
      .map((meta) => {
        const res = simData.results[meta.key];
        const snap = getAlgoSnapshotAtFrame(res, frame);
        const util = snap.metrics.totalMem > 0
          ? ((100 * snap.metrics.usedMem) / snap.metrics.totalMem).toFixed(1)
          : "0.0";

        const blocksHtml = snap.segments
          .map((seg, segIdx) => {
            const scanInfo = snap.scanStatusMap[segIdx];
            let blockClass = "mem-block";
            let pillHtml = "";

            if (snap.chosenSegIdx === segIdx && frame && frame.type === "commit") {
              blockClass += " scan-chosen";
              pillHtml = `<span class="scan-pill chosen">✓ CHOSEN</span>`;
            } else if (scanInfo) {
              blockClass += ` scan-${scanInfo.status}`;
              if (scanInfo.status === "eligible") {
                pillHtml = `<span class="scan-pill eligible">Fits (+${scanInfo.leftover} KB)</span>`;
              } else if (scanInfo.status === "too_small") {
                pillHtml = `<span class="scan-pill too_small">Too Small</span>`;
              }
            }

            const barScalePct = Math.max(24, Math.min(100, (seg.size / maxSegSize) * 100));
            let innerBarHtml = "";

            if (seg.allocated) {
              const pColor = PROCESS_COLORS[seg.processIdx % PROCESS_COLORS.length];
              const usedPct = (seg.processSize / seg.size) * 100;
              const fragPct = (seg.internalFrag / seg.size) * 100;
              innerBarHtml = `
                <div class="mem-bar-used" style="width:${usedPct.toFixed(2)}%;background:${pColor}">
                  P${seg.processIdx + 1} (${seg.processSize} KB)
                </div>
                ${
                  seg.internalFrag > 0
                    ? `<div class="mem-bar-frag" style="width:${fragPct.toFixed(2)}%" title="Internal Fragmentation: ${seg.internalFrag} KB">
                        ${fragPct > 16 ? `Frag ${seg.internalFrag}` : ""}
                      </div>`
                    : ""
                }
              `;
            } else {
              innerBarHtml = `<div class="mem-bar-free-label">Free Hole • ${seg.size} KB</div>`;
            }

            return `
              <div class="${blockClass}">
                ${pillHtml}
                <div class="mem-block-top">
                  <span class="mem-block-id">B${seg.id} • ${seg.size} KB</span>
                  <span class="mem-block-addr">[${seg.start}–${seg.start + seg.size} KB]</span>
                </div>
                <div class="mem-bar-outer" style="width:${barScalePct.toFixed(1)}%">
                  ${innerBarHtml}
                </div>
              </div>
            `;
          })
          .join("");

        const rowsHtml = simData.processes
          .map((pSize, pIdx) => {
            if (pIdx > snap.completedUpTo) {
              return `
                <tr>
                  <td>P${pIdx + 1}</td>
                  <td>${pSize}</td>
                  <td>—</td>
                  <td>—</td>
                  <td class="status-wait">Pending</td>
                </tr>
              `;
            }
            const st = res.steps[pIdx];
            if (st.allocated) {
              const waste = res.mode === "fixed"
                ? (st.inspections.find((x) => x.segIdx === st.chosenSegIdx)?.leftover ?? 0)
                : 0;
              return `
                <tr>
                  <td>P${pIdx + 1}</td>
                  <td>${pSize}</td>
                  <td>B${st.chosenBlockId}</td>
                  <td>${waste} KB</td>
                  <td class="status-ok">Allocated</td>
                </tr>
              `;
            }
            return `
              <tr>
                <td>P${pIdx + 1}</td>
                <td>${pSize}</td>
                <td>—</td>
                <td>—</td>
                <td class="status-fail">Not Allocated</td>
              </tr>
            `;
          })
          .join("");

        return `
          <article class="algo-card">
            <div class="algo-header">
              <div>
                <h3 class="algo-title">${meta.title}</h3>
                <p class="algo-rule">${meta.rule}</p>
              </div>
              <span class="algo-tag">${meta.tag}</span>
            </div>

            <div class="kpi-row">
              <div class="kpi">
                <div class="kpi-val">${snap.metrics.allocated}/${simData.processes.length}</div>
                <div class="kpi-lbl">Allocated</div>
              </div>
              <div class="kpi">
                <div class="kpi-val">${util}%</div>
                <div class="kpi-lbl">Used</div>
              </div>
              <div class="kpi">
                <div class="kpi-val">${snap.metrics.internalFrag} KB</div>
                <div class="kpi-lbl">Int Frag</div>
              </div>
              <div class="kpi">
                <div class="kpi-val">${snap.metrics.scans}</div>
                <div class="kpi-lbl">Scans</div>
              </div>
            </div>

            <div class="narration ${snap.narrationClass}">${snap.narration}</div>

            <div class="memory-track">${blocksHtml}</div>

            <table class="mini-table">
              <thead>
                <tr>
                  <th>Proc</th>
                  <th>Size</th>
                  <th>Block</th>
                  <th>Waste</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </article>
        `;
      })
      .join("");
  }

  function renderSummaryTable(simData) {
    const rows = ALGO_META.map((m) => ({ meta: m, res: simData.results[m.key] }));
    const maxAlloc = Math.max(...rows.map((r) => r.res.allocatedProcesses));
    const maxUtil = Math.max(...rows.map((r) => r.res.utilizationPct));
    const minScans = Math.min(...rows.map((r) => r.res.totalScans));

    summaryBody.innerHTML = rows
      .map(({ meta, res }) => {
        const allocClass = res.allocatedProcesses === maxAlloc ? "best-cell" : "";
        const utilClass = res.utilizationPct === maxUtil ? "best-cell" : "";
        const scanClass = res.totalScans === minScans ? "best-cell" : "";
        return `
          <tr>
            <td><strong>${meta.title}</strong></td>
            <td>${meta.tag}</td>
            <td class="num ${allocClass}">${res.allocatedProcesses} / ${res.processCount}</td>
            <td class="num">${res.totalAllocatedMem} / ${res.totalMemory} KB</td>
            <td class="num ${utilClass}">${res.utilizationPct.toFixed(1)}%</td>
            <td class="num">${res.totalInternalFrag} KB</td>
            <td class="num">${res.totalFreeMem} KB</td>
            <td class="num ${scanClass}">${res.totalScans}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderFrame() {
    if (!state.simData || state.frames.length === 0) return;
    const frame = state.frames[state.frameIdx];
    timelineStatus.textContent = `Step ${state.frameIdx + 1}/${state.frames.length} • ${frame.label}`;

    renderProcessQueue(state.simData, frame);
    renderAlgorithmCards(state.simData, frame);
    updateTransportButtons();
  }

  function updateTransportButtons() {
    const hasFrames = state.frames.length > 0;
    playPauseBtn.disabled = !hasFrames;
    resetBtn.disabled = !hasFrames;
    prevBtn.disabled = !hasFrames || state.frameIdx <= 0;
    nextBtn.disabled = !hasFrames || state.frameIdx >= state.frames.length - 1;
    playPauseBtn.textContent = state.playing ? "⏸ Pause" : "▶ Play";
  }

  function stopPlayback() {
    state.playing = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    updateTransportButtons();
  }

  function scheduleNextTick() {
    if (!state.playing) return;
    const baseDelay = 720 / state.speed;
    state.timer = setTimeout(() => {
      if (!state.playing) return;
      if (state.frameIdx < state.frames.length - 1) {
        state.frameIdx++;
        renderFrame();
        scheduleNextTick();
      } else {
        stopPlayback();
      }
    }, baseDelay);
  }

  function startPlayback() {
    if (!state.frames.length) return;
    if (state.frameIdx >= state.frames.length - 1) {
      state.frameIdx = 0;
      renderFrame();
    }
    state.playing = true;
    updateTransportButtons();
    scheduleNextTick();
  }

  // Client-side JS fallback matching memory_sim.c when no C server is running (e.g. static hosting on Render/GitHub Pages)
  function simulateAlgorithmLocal(blocks, processes, algoKey, algoName, mode) {
    let segs = [];
    let addr = 0;
    let totalMemory = 0;

    for (let i = 0; i < blocks.length && i < 32; i++) {
      segs.push({
        id: i + 1,
        start: addr,
        size: blocks[i],
        allocated: false,
        processIdx: -1,
        processSize: 0,
        internalFrag: 0
      });
      addr += blocks[i];
      totalMemory += blocks[i];
    }

    const initialSegments = segs.map((s) => ({ ...s }));
    const totalRequestedMem = processes.slice(0, 32).reduce((sum, v) => sum + v, 0);
    const steps = [];
    let totalScans = 0;

    for (let p = 0; p < processes.length && p < 32; p++) {
      const psize = processes[p];
      let chosen = -1;
      let bestMetric = 0;
      let scans = 0;
      const inspections = [];

      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        scans++;
        if (seg.allocated) {
          inspections.push({ segIdx: i, blockId: seg.id, segSize: seg.size, status: "occupied", leftover: 0 });
        } else if (seg.size < psize) {
          inspections.push({ segIdx: i, blockId: seg.id, segSize: seg.size, status: "too_small", leftover: seg.size - psize });
        } else {
          const waste = seg.size - psize;
          inspections.push({ segIdx: i, blockId: seg.id, segSize: seg.size, status: "eligible", leftover: waste });
          if (algoKey === "first_fit") {
            chosen = i;
            break;
          } else if (algoKey === "best_fit") {
            if (chosen === -1 || waste < bestMetric) {
              chosen = i;
              bestMetric = waste;
            }
          } else if (algoKey === "worst_fit") {
            if (chosen === -1 || waste > bestMetric) {
              chosen = i;
              bestMetric = waste;
            }
          }
        }
      }

      totalScans += scans;
      let chosenBlockId = -1;

      if (chosen !== -1) {
        chosenBlockId = segs[chosen].id;
        if (mode === "fixed" || segs[chosen].size === psize || segs.length >= 128) {
          segs[chosen] = {
            ...segs[chosen],
            allocated: true,
            processIdx: p,
            processSize: psize,
            internalFrag: segs[chosen].size - psize
          };
        } else {
          const orig = segs[chosen];
          const allocSeg = {
            id: orig.id,
            start: orig.start,
            size: psize,
            allocated: true,
            processIdx: p,
            processSize: psize,
            internalFrag: 0
          };
          const holeSeg = {
            id: orig.id,
            start: orig.start + psize,
            size: orig.size - psize,
            allocated: false,
            processIdx: -1,
            processSize: 0,
            internalFrag: 0
          };
          segs.splice(chosen, 1, allocSeg, holeSeg);
        }
      }

      let allocatedProcesses = 0;
      let totalAllocatedMem = 0;
      let totalInternalFrag = 0;
      let totalFreeMem = 0;
      for (const s of segs) {
        if (s.allocated) {
          allocatedProcesses++;
          totalAllocatedMem += s.processSize;
          totalInternalFrag += s.internalFrag;
        } else {
          totalFreeMem += s.size;
        }
      }

      steps.push({
        processIdx: p,
        processSize: psize,
        allocated: chosen !== -1,
        chosenSegIdx: chosen,
        chosenBlockId,
        scansCount: scans,
        allocatedProcesses,
        totalAllocatedMem,
        totalInternalFrag,
        totalFreeMem,
        inspections,
        afterSegments: segs.map((s) => ({ ...s }))
      });
    }

    const last = steps[steps.length - 1];
    const allocatedProcesses = last ? last.allocatedProcesses : 0;
    const totalAllocatedMem = last ? last.totalAllocatedMem : 0;
    const totalInternalFrag = last ? last.totalInternalFrag : 0;
    const totalFreeMem = last ? last.totalFreeMem : totalMemory;
    const externalFrag = allocatedProcesses < processes.length ? totalFreeMem : 0;
    const utilizationPct = totalMemory > 0 ? Number(((100 * totalAllocatedMem) / totalMemory).toFixed(2)) : 0;

    return {
      name: algoName,
      mode,
      totalMemory,
      totalRequestedMem,
      allocatedProcesses,
      processCount: processes.length,
      totalAllocatedMem,
      totalInternalFrag,
      totalFreeMem,
      externalFrag,
      utilizationPct,
      totalScans,
      initialSegments,
      steps
    };
  }

  function simulateLocal(blocks, processes, mode) {
    return {
      engine: "Browser JS Fallback",
      mode,
      blocks: blocks.slice(0, 32),
      processes: processes.slice(0, 32),
      results: {
        worst_fit: simulateAlgorithmLocal(blocks, processes, "worst_fit", "Worst Fit", mode),
        best_fit: simulateAlgorithmLocal(blocks, processes, "best_fit", "Best Fit", mode),
        first_fit: simulateAlgorithmLocal(blocks, processes, "first_fit", "First Fit", mode)
      }
    };
  }

  async function runSimulation(autoPlay = true) {
    stopPlayback();

    const blocks = parseList(blocksInput.value, 32);
    const processes = parseList(processesInput.value, 32);

    if (!blocks.length || !processes.length) {
      timelineStatus.textContent = "Enter at least one positive block and process size.";
      return;
    }

    runBtn.disabled = true;
    timelineStatus.textContent = "Running simulation…";

    try {
      let data = null;
      try {
        const response = await fetch("/api/simulate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blocks, processes, mode: state.mode })
        });
        if (response.ok) {
          const text = await response.text();
          if (text) {
            const parsed = JSON.parse(text);
            if (parsed && parsed.results) {
              data = parsed;
            }
          }
        }
      } catch (_apiErr) {
        // Static hosting (Render / GitHub Pages) or offline file: use client-side JS fallback
      }

      if (!data) {
        data = simulateLocal(blocks, processes, state.mode);
      }

      state.simData = data;
      state.frames = buildAnimationFrames(data);
      state.frameIdx = 0;

      renderSummaryTable(data);
      renderFrame();

      if (autoPlay) {
        startPlayback();
      }
    } catch (err) {
      timelineStatus.textContent = `Simulation error: ${err.message}`;
    } finally {
      runBtn.disabled = false;
    }
  }

  // Event Listeners
  blocksInput.addEventListener("input", renderChipPreviews);
  processesInput.addEventListener("input", renderChipPreviews);

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.mode = btn.dataset.mode;
      const label = state.mode === "fixed" ? "Fixed Partitions" : "Dynamic Splitting";
      modeBadge.textContent = label;
      summaryModeNote.textContent = `Showing metrics for ${label}`;
      runSimulation(true);
    });
  });

  document.querySelectorAll(".view-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".view-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.view = btn.dataset.view;
      if (state.simData) renderFrame();
    });
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.preset;
      if (preset === "textbook") {
        blocksInput.value = "100, 500, 200, 300, 600";
        processesInput.value = "212, 417, 112, 426";
      } else if (preset === "frag") {
        blocksInput.value = "150, 350, 200, 450, 120";
        processesInput.value = "110, 340, 190, 140, 260";
      } else if (preset === "tight") {
        blocksInput.value = "256, 128, 512, 64, 384";
        processesInput.value = "120, 250, 60, 380, 500";
      } else if (preset === "random") {
        const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
        const bCount = randInt(4, 6);
        const pCount = randInt(4, 5);
        const bArr = Array.from({ length: bCount }, () => randInt(8, 60) * 10);
        const pArr = Array.from({ length: pCount }, () => randInt(6, 48) * 10);
        blocksInput.value = bArr.join(", ");
        processesInput.value = pArr.join(", ");
      }
      renderChipPreviews();
      runSimulation(true);
    });
  });

  runBtn.addEventListener("click", () => runSimulation(true));

  playPauseBtn.addEventListener("click", () => {
    if (state.playing) {
      stopPlayback();
    } else {
      startPlayback();
    }
  });

  prevBtn.addEventListener("click", () => {
    stopPlayback();
    if (state.frameIdx > 0) {
      state.frameIdx--;
      renderFrame();
    }
  });

  nextBtn.addEventListener("click", () => {
    stopPlayback();
    if (state.frameIdx < state.frames.length - 1) {
      state.frameIdx++;
      renderFrame();
    }
  });

  resetBtn.addEventListener("click", () => {
    stopPlayback();
    state.frameIdx = 0;
    renderFrame();
  });

  speedSlider.addEventListener("input", () => {
    state.speed = parseFloat(speedSlider.value);
    speedLabel.textContent = `${state.speed.toFixed(1)}×`;
  });

  // Initialize on load
  renderChipPreviews();
  checkEngineHealth();
  runSimulation(true);
})();
(function () {
  "use strict";

  const PROCESS_COLORS = [
    "#38bdf8", "#a78bfa", "#34d399", "#fbbf24",
    "#f472b6", "#fb7185", "#2dd4bf", "#60a5fa",
    "#c084fc", "#facc15", "#4ade80", "#fb923c"
  ];

  const ALGO_META = [
    {
      key: "worst_fit",
      title: "a) Worst Fit",
      rule: "Allocates into the largest available hole (maximizes leftover)",
      tag: "Max Leftover"
    },
    {
      key: "best_fit",
      title: "b) Best Fit",
      rule: "Allocates into the smallest hole that fits (minimizes waste)",
      tag: "Min Leftover"
    },
    {
      key: "first_fit",
      title: "c) First Fit",
      rule: "Allocates into the first hole large enough from the start",
      tag: "First Match"
    }
  ];

  const state = {
    mode: "fixed",
    view: "all",
    simData: null,
    frames: [],
    frameIdx: -1,
    playing: false,
    timer: null,
    speed: 1.0
  };

  // DOM Elements
  const blocksInput = document.getElementById("blocksInput");
  const processesInput = document.getElementById("processesInput");
  const blocksPreview = document.getElementById("blocksPreview");
  const processesPreview = document.getElementById("processesPreview");
  const engineBadge = document.getElementById("engineBadge");
  const modeBadge = document.getElementById("modeBadge");
  const summaryModeNote = document.getElementById("summaryModeNote");
  const processQueueStrip = document.getElementById("processQueueStrip");
  const algoGrid = document.getElementById("algoGrid");
  const summaryBody = document.getElementById("summaryBody");
  const timelineStatus = document.getElementById("timelineStatus");

  const runBtn = document.getElementById("runBtn");
  const playPauseBtn = document.getElementById("playPauseBtn");
  const prevBtn = document.getElementById("prevBtn");
  const nextBtn = document.getElementById("nextBtn");
  const resetBtn = document.getElementById("resetBtn");
  const speedSlider = document.getElementById("speedSlider");
  const speedLabel = document.getElementById("speedLabel");

  function parseList(str, maxCount) {
    return str
      .split(/[\s,]+/)
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0)
      .slice(0, maxCount);
  }

  function renderChipPreviews() {
    const blocks = parseList(blocksInput.value, 32);
    const procs = parseList(processesInput.value, 32);

    blocksPreview.innerHTML = blocks
      .map((b, i) => `<span class="mini-chip">B${i + 1}: ${b} KB</span>`)
      .join("");

    processesPreview.innerHTML = procs
      .map(
        (p, i) =>
          `<span class="mini-chip" style="border-color:${PROCESS_COLORS[i % PROCESS_COLORS.length]}55;color:#e2e8f0;">P${i + 1}: ${p} KB</span>`
      )
      .join("");
  }

  async function checkEngineHealth() {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error("Health check failed");
      const data = await res.json();
      engineBadge.textContent = `● Connected: ${data.engine || "C Engine"}`;
      engineBadge.className = "badge badge-online";
    } catch (_err) {
      engineBadge.textContent = "● Offline Preview Mode";
      engineBadge.className = "badge badge-offline";
    }
  }

  // Deterministic timeline frames built from C backend trace
  function buildAnimationFrames(simData) {
    const frames = [];
    const results = simData.results;
    const keys = ["worst_fit", "best_fit", "first_fit"];
    const procCount = simData.processes.length;

    // Frame 0: initial empty memory state
    frames.push({
      type: "init",
      processIdx: -1,
      scanStep: -1,
      label: "Initial Memory Layout"
    });

    for (let p = 0; p < procCount; p++) {
      let maxScans = 0;
      for (const k of keys) {
        const st = results[k].steps[p];
        if (st && st.inspections.length > maxScans) {
          maxScans = st.inspections.length;
        }
      }

      // Scanning frames for process p
      for (let s = 0; s < maxScans; s++) {
        frames.push({
          type: "scan",
          processIdx: p,
          scanStep: s,
          label: `P${p + 1} (${simData.processes[p]} KB) • Scanning block ${s + 1}/${maxScans}`
        });
      }

      // Commit / allocation frame for process p
      frames.push({
        type: "commit",
        processIdx: p,
        scanStep: maxScans,
        label: `P${p + 1} (${simData.processes[p]} KB) • Allocation Decision`
      });
    }

    return frames;
  }

  function getAlgoSnapshotAtFrame(algoResult, frame) {
    if (!frame || frame.type === "init") {
      return {
        segments: algoResult.initialSegments,
        activeScanSegIdx: -1,
        scanStatusMap: {},
        chosenSegIdx: -1,
        narration: "Waiting to start simulation…",
        narrationClass: "",
        completedUpTo: -1,
        metrics: {
          allocated: 0,
          totalMem: algoResult.totalMemory,
          usedMem: 0,
          internalFrag: 0,
          freeMem: algoResult.totalMemory,
          scans: 0
        }
      };
    }

    const p = frame.processIdx;
    const prevStep = p > 0 ? algoResult.steps[p - 1] : null;
    const curStep = algoResult.steps[p];

    let totalScansSoFar = 0;
    for (let i = 0; i < p; i++) {
      totalScansSoFar += algoResult.steps[i].scansCount;
    }

    if (frame.type === "scan") {
      const preSegments = prevStep ? prevStep.afterSegments : algoResult.initialSegments;
      const insCount = Math.min(frame.scanStep + 1, curStep.inspections.length);
      const scanStatusMap = {};
      let activeScanSegIdx = -1;
      let narration = "";

      for (let i = 0; i < insCount; i++) {
        const ins = curStep.inspections[i];
        scanStatusMap[ins.segIdx] = ins;
        activeScanSegIdx = ins.segIdx;
      }

      const lastIns = curStep.inspections[insCount - 1];
      if (lastIns) {
        if (lastIns.status === "occupied") {
          narration = `Checking B${lastIns.blockId} (${lastIns.segSize} KB): already occupied.`;
        } else if (lastIns.status === "too_small") {
          narration = `Checking B${lastIns.blockId} (${lastIns.segSize} KB): too small for P${p + 1} (${curStep.processSize} KB).`;
        } else {
          narration = `Checking B${lastIns.blockId} (${lastIns.segSize} KB): fits! Leftover = ${lastIns.leftover} KB.`;
        }
      }

      return {
        segments: preSegments,
        activeScanSegIdx,
        scanStatusMap,
        chosenSegIdx: -1,
        narration,
        narrationClass: "",
        completedUpTo: p - 1,
        metrics: {
          allocated: prevStep ? prevStep.allocatedProcesses : 0,
          totalMem: algoResult.totalMemory,
          usedMem: prevStep ? prevStep.totalAllocatedMem : 0,
          internalFrag: prevStep ? prevStep.totalInternalFrag : 0,
          freeMem: prevStep ? prevStep.totalFreeMem : algoResult.totalMemory,
          scans: totalScansSoFar + insCount
        }
      };
    }

    // Commit frame
    let narration = "";
    let narrationClass = "success";
    if (curStep.allocated) {
      const waste = algoResult.mode === "fixed"
        ? (curStep.inspections.find((x) => x.segIdx === curStep.chosenSegIdx)?.leftover ?? 0)
        : 0;
      const modeDetail = algoResult.mode === "fixed"
        ? `Internal Frag: ${waste} KB`
        : `Remaining hole split cleanly`;
      narration = `Allocated P${p + 1} (${curStep.processSize} KB) → Block B${curStep.chosenBlockId}. ${modeDetail}.`;
    } else {
      narration = `Failed to allocate P${p + 1} (${curStep.processSize} KB): no contiguous free block large enough.`;
      narrationClass = "warn";
    }

    return {
      segments: curStep.afterSegments,
      activeScanSegIdx: -1,
      scanStatusMap: {},
      chosenSegIdx: curStep.allocated ? curStep.chosenSegIdx : -1,
      narration,
      narrationClass,
      completedUpTo: p,
      metrics: {
        allocated: curStep.allocatedProcesses,
        totalMem: algoResult.totalMemory,
        usedMem: curStep.totalAllocatedMem,
        internalFrag: curStep.totalInternalFrag,
        freeMem: curStep.totalFreeMem,
        scans: totalScansSoFar + curStep.scansCount
      }
    };
  }

  function renderProcessQueue(simData, frame) {
    const activeP = frame ? frame.processIdx : -1;
    const isCommit = frame && frame.type === "commit";
    const procs = simData.processes;
    const firstKey = state.view === "all" ? "worst_fit" : state.view;
    const refAlgo = simData.results[firstKey];

    processQueueStrip.innerHTML = procs
      .map((size, idx) => {
        const color = PROCESS_COLORS[idx % PROCESS_COLORS.length];
        const isActive = idx === activeP;
        const isDone = idx < activeP || (idx === activeP && isCommit);
        let statusTag = "Pending";
        if (isActive && !isCommit) {
          statusTag = "⚡ Scanning";
        } else if (isDone && refAlgo && refAlgo.steps[idx]) {
          if (state.view === "all") {
            statusTag = "Processed";
          } else {
            statusTag = refAlgo.steps[idx].allocated ? "✓ Allocated" : "✕ Waiting";
          }
        }
        return `
          <div class="proc-pill ${isActive ? "active" : ""} ${isDone ? "done" : ""}">
            <span class="proc-color" style="background:${color}"></span>
            <span><strong>P${idx + 1}</strong>: ${size} KB</span>
            <span class="hint">${statusTag}</span>
          </div>
        `;
      })
      .join("");
  }

  function renderAlgorithmCards(simData, frame) {
    const visibleAlgos =
      state.view === "all"
        ? ALGO_META
        : ALGO_META.filter((a) => a.key === state.view);

    algoGrid.className = visibleAlgos.length === 1 ? "algo-grid single" : "algo-grid";

    const maxSegSize = Math.max(...simData.blocks, 1);

    algoGrid.innerHTML = visibleAlgos
      .map((meta) => {
        const res = simData.results[meta.key];
        const snap = getAlgoSnapshotAtFrame(res, frame);
        const util = snap.metrics.totalMem > 0
          ? ((100 * snap.metrics.usedMem) / snap.metrics.totalMem).toFixed(1)
          : "0.0";

        const blocksHtml = snap.segments
          .map((seg, segIdx) => {
            const scanInfo = snap.scanStatusMap[segIdx];
            let blockClass = "mem-block";
            let pillHtml = "";

            if (snap.chosenSegIdx === segIdx && frame && frame.type === "commit") {
              blockClass += " scan-chosen";
              pillHtml = `<span class="scan-pill chosen">✓ CHOSEN</span>`;
            } else if (scanInfo) {
              blockClass += ` scan-${scanInfo.status}`;
              if (scanInfo.status === "eligible") {
                pillHtml = `<span class="scan-pill eligible">Fits (+${scanInfo.leftover} KB)</span>`;
              } else if (scanInfo.status === "too_small") {
                pillHtml = `<span class="scan-pill too_small">Too Small</span>`;
              }
            }

            const barScalePct = Math.max(24, Math.min(100, (seg.size / maxSegSize) * 100));
            let innerBarHtml = "";

            if (seg.allocated) {
              const pColor = PROCESS_COLORS[seg.processIdx % PROCESS_COLORS.length];
              const usedPct = (seg.processSize / seg.size) * 100;
              const fragPct = (seg.internalFrag / seg.size) * 100;
              innerBarHtml = `
                <div class="mem-bar-used" style="width:${usedPct.toFixed(2)}%;background:${pColor}">
                  P${seg.processIdx + 1} (${seg.processSize} KB)
                </div>
                ${
                  seg.internalFrag > 0
                    ? `<div class="mem-bar-frag" style="width:${fragPct.toFixed(2)}%" title="Internal Fragmentation: ${seg.internalFrag} KB">
                        ${fragPct > 16 ? `Frag ${seg.internalFrag}` : ""}
                      </div>`
                    : ""
                }
              `;
            } else {
              innerBarHtml = `<div class="mem-bar-free-label">Free Hole • ${seg.size} KB</div>`;
            }

            return `
              <div class="${blockClass}">
                ${pillHtml}
                <div class="mem-block-top">
                  <span class="mem-block-id">B${seg.id} • ${seg.size} KB</span>
                  <span class="mem-block-addr">[${seg.start}–${seg.start + seg.size} KB]</span>
                </div>
                <div class="mem-bar-outer" style="width:${barScalePct.toFixed(1)}%">
                  ${innerBarHtml}
                </div>
              </div>
            `;
          })
          .join("");

        const rowsHtml = simData.processes
          .map((pSize, pIdx) => {
            if (pIdx > snap.completedUpTo) {
              return `
                <tr>
                  <td>P${pIdx + 1}</td>
                  <td>${pSize}</td>
                  <td>—</td>
                  <td>—</td>
                  <td class="status-wait">Pending</td>
                </tr>
              `;
            }
            const st = res.steps[pIdx];
            if (st.allocated) {
              const waste = res.mode === "fixed"
                ? (st.inspections.find((x) => x.segIdx === st.chosenSegIdx)?.leftover ?? 0)
                : 0;
              return `
                <tr>
                  <td>P${pIdx + 1}</td>
                  <td>${pSize}</td>
                  <td>B${st.chosenBlockId}</td>
                  <td>${waste} KB</td>
                  <td class="status-ok">Allocated</td>
                </tr>
              `;
            }
            return `
              <tr>
                <td>P${pIdx + 1}</td>
                <td>${pSize}</td>
                <td>—</td>
                <td>—</td>
                <td class="status-fail">Not Allocated</td>
              </tr>
            `;
          })
          .join("");

        return `
          <article class="algo-card">
            <div class="algo-header">
              <div>
                <h3 class="algo-title">${meta.title}</h3>
                <p class="algo-rule">${meta.rule}</p>
              </div>
              <span class="algo-tag">${meta.tag}</span>
            </div>

            <div class="kpi-row">
              <div class="kpi">
                <div class="kpi-val">${snap.metrics.allocated}/${simData.processes.length}</div>
                <div class="kpi-lbl">Allocated</div>
              </div>
              <div class="kpi">
                <div class="kpi-val">${util}%</div>
                <div class="kpi-lbl">Used</div>
              </div>
              <div class="kpi">
                <div class="kpi-val">${snap.metrics.internalFrag} KB</div>
                <div class="kpi-lbl">Int Frag</div>
              </div>
              <div class="kpi">
                <div class="kpi-val">${snap.metrics.scans}</div>
                <div class="kpi-lbl">Scans</div>
              </div>
            </div>

            <div class="narration ${snap.narrationClass}">${snap.narration}</div>

            <div class="memory-track">${blocksHtml}</div>

            <table class="mini-table">
              <thead>
                <tr>
                  <th>Proc</th>
                  <th>Size</th>
                  <th>Block</th>
                  <th>Waste</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </article>
        `;
      })
      .join("");
  }

  function renderSummaryTable(simData) {
    const rows = ALGO_META.map((m) => ({ meta: m, res: simData.results[m.key] }));
    const maxAlloc = Math.max(...rows.map((r) => r.res.allocatedProcesses));
    const maxUtil = Math.max(...rows.map((r) => r.res.utilizationPct));
    const minScans = Math.min(...rows.map((r) => r.res.totalScans));

    summaryBody.innerHTML = rows
      .map(({ meta, res }) => {
        const allocClass = res.allocatedProcesses === maxAlloc ? "best-cell" : "";
        const utilClass = res.utilizationPct === maxUtil ? "best-cell" : "";
        const scanClass = res.totalScans === minScans ? "best-cell" : "";
        return `
          <tr>
            <td><strong>${meta.title}</strong></td>
            <td>${meta.tag}</td>
            <td class="num ${allocClass}">${res.allocatedProcesses} / ${res.processCount}</td>
            <td class="num">${res.totalAllocatedMem} / ${res.totalMemory} KB</td>
            <td class="num ${utilClass}">${res.utilizationPct.toFixed(1)}%</td>
            <td class="num">${res.totalInternalFrag} KB</td>
            <td class="num">${res.totalFreeMem} KB</td>
            <td class="num ${scanClass}">${res.totalScans}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderFrame() {
    if (!state.simData || state.frames.length === 0) return;
    const frame = state.frames[state.frameIdx];
    timelineStatus.textContent = `Step ${state.frameIdx + 1}/${state.frames.length} • ${frame.label}`;

    renderProcessQueue(state.simData, frame);
    renderAlgorithmCards(state.simData, frame);
    updateTransportButtons();
  }

  function updateTransportButtons() {
    const hasFrames = state.frames.length > 0;
    playPauseBtn.disabled = !hasFrames;
    resetBtn.disabled = !hasFrames;
    prevBtn.disabled = !hasFrames || state.frameIdx <= 0;
    nextBtn.disabled = !hasFrames || state.frameIdx >= state.frames.length - 1;
    playPauseBtn.textContent = state.playing ? "⏸ Pause" : "▶ Play";
  }

  function stopPlayback() {
    state.playing = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    updateTransportButtons();
  }

  function scheduleNextTick() {
    if (!state.playing) return;
    const baseDelay = 720 / state.speed;
    state.timer = setTimeout(() => {
      if (!state.playing) return;
      if (state.frameIdx < state.frames.length - 1) {
        state.frameIdx++;
        renderFrame();
        scheduleNextTick();
      } else {
        stopPlayback();
      }
    }, baseDelay);
  }

  function startPlayback() {
    if (!state.frames.length) return;
    if (state.frameIdx >= state.frames.length - 1) {
      state.frameIdx = 0;
      renderFrame();
    }
    state.playing = true;
    updateTransportButtons();
    scheduleNextTick();
  }

  async function runSimulation(autoPlay = true) {
    stopPlayback();

    const blocks = parseList(blocksInput.value, 32);
    const processes = parseList(processesInput.value, 32);

    if (!blocks.length || !processes.length) {
      timelineStatus.textContent = "Enter at least one positive block and process size.";
      return;
    }

    runBtn.disabled = true;
    timelineStatus.textContent = "Calling C simulator (/api/simulate)…";

    try {
      const response = await fetch("/api/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blocks, processes, mode: state.mode })
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();

      state.simData = data;
      state.frames = buildAnimationFrames(data);
      state.frameIdx = 0;

      renderSummaryTable(data);
      renderFrame();

      if (autoPlay) {
        startPlayback();
      }
    } catch (err) {
      timelineStatus.textContent = `Simulation error: ${err.message}. Start memory_sim.exe server.`;
    } finally {
      runBtn.disabled = false;
    }
  }

  // Event Listeners
  blocksInput.addEventListener("input", renderChipPreviews);
  processesInput.addEventListener("input", renderChipPreviews);

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.mode = btn.dataset.mode;
      const label = state.mode === "fixed" ? "Fixed Partitions" : "Dynamic Splitting";
      modeBadge.textContent = label;
      summaryModeNote.textContent = `Showing metrics for ${label}`;
      runSimulation(true);
    });
  });

  document.querySelectorAll(".view-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".view-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.view = btn.dataset.view;
      if (state.simData) renderFrame();
    });
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.preset;
      if (preset === "textbook") {
        blocksInput.value = "100, 500, 200, 300, 600";
        processesInput.value = "212, 417, 112, 426";
      } else if (preset === "frag") {
        blocksInput.value = "150, 350, 200, 450, 120";
        processesInput.value = "110, 340, 190, 140, 260";
      } else if (preset === "tight") {
        blocksInput.value = "256, 128, 512, 64, 384";
        processesInput.value = "120, 250, 60, 380, 500";
      } else if (preset === "random") {
        const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
        const bCount = randInt(4, 6);
        const pCount = randInt(4, 5);
        const bArr = Array.from({ length: bCount }, () => randInt(8, 60) * 10);
        const pArr = Array.from({ length: pCount }, () => randInt(6, 48) * 10);
        blocksInput.value = bArr.join(", ");
        processesInput.value = pArr.join(", ");
      }
      renderChipPreviews();
      runSimulation(true);
    });
  });

  runBtn.addEventListener("click", () => runSimulation(true));

  playPauseBtn.addEventListener("click", () => {
    if (state.playing) {
      stopPlayback();
    } else {
      startPlayback();
    }
  });

  prevBtn.addEventListener("click", () => {
    stopPlayback();
    if (state.frameIdx > 0) {
      state.frameIdx--;
      renderFrame();
    }
  });

  nextBtn.addEventListener("click", () => {
    stopPlayback();
    if (state.frameIdx < state.frames.length - 1) {
      state.frameIdx++;
      renderFrame();
    }
  });

  resetBtn.addEventListener("click", () => {
    stopPlayback();
    state.frameIdx = 0;
    renderFrame();
  });

  speedSlider.addEventListener("input", () => {
    state.speed = parseFloat(speedSlider.value);
    speedLabel.textContent = `${state.speed.toFixed(1)}×`;
  });

  // Initialize on load
  renderChipPreviews();
  checkEngineHealth();
  runSimulation(true);
})();
