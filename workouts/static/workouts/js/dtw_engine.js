window.DTWEngine = (function () {
  const TARGET_FRAMES = 60;
  const DEFAULT_BASE_URL = "/static/workouts/gold_forms";

  const JOINT_LABELS = {
    left_elbow: "left elbow",
    right_elbow: "right elbow",
    left_shoulder: "left shoulder",
    right_shoulder: "right shoulder",
    left_knee: "left knee",
    right_knee: "right knee",
    left_hip: "left hip",
    right_hip: "right hip",
    torso_lean: "torso angle",
    left_ankle: "left ankle",
    right_ankle: "right ankle",
    hip_symmetry: "hip alignment",
    shoulder_symmetry: "shoulder alignment",
    torso_lateral_tilt: "torso tilt",
  };

  function resampleCurve(values, targetLen = TARGET_FRAMES) {
    const n = values.length;
    if (n === 0) return [];
    if (n === 1) return Array(targetLen).fill(values[0]);

    const out = new Array(targetLen);
    for (let i = 0; i < targetLen; i++) {
      const pos = (i * (n - 1)) / (targetLen - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(n - 1, lo + 1);
      const frac = pos - lo;
      out[i] = values[lo] * (1 - frac) + values[hi] * frac;
    }
    return out;
  }

  // Sakoe-Chiba banded 1D Dynamic Time Warping distance (mean per-step degree error)
  function dtwDistance1D(seqA, seqB, bandRatio = 0.25) {
    const n = seqA.length;
    const m = seqB.length;
    if (!n || !m) return Infinity;

    const band = Math.max(5, Math.ceil(Math.max(n, m) * bandRatio));
    const INF = 1e9;
    let prev = new Float64Array(m + 1).fill(INF);
    let curr = new Float64Array(m + 1).fill(INF);
    prev[0] = 0;

    for (let i = 1; i <= n; i++) {
      curr.fill(INF);
      const jCenter = Math.round((i * m) / n);
      const jStart = Math.max(1, jCenter - band);
      const jEnd = Math.min(m, jCenter + band);

      for (let j = jStart; j <= jEnd; j++) {
        const cost = Math.abs(seqA[i - 1] - seqB[j - 1]);
        const bestPrev = Math.min(prev[j], curr[j - 1], prev[j - 1]);
        curr[j] = cost + bestPrev;
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }

    return prev[m] / Math.max(n, m);
  }

  function extractValidSeries(frameBuffer, jointKey) {
    const vals = [];
    for (let i = 0; i < frameBuffer.length; i++) {
      const v = frameBuffer[i]?.angles?.[jointKey];
      if (typeof v === "number" && !Number.isNaN(v)) {
        vals.push(v);
      }
    }
    return vals;
  }

  function minMaxOf(arr) {
    if (!arr || !arr.length) return { min: null, max: null, range: 0 };
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] < min) min = arr[i];
      if (arr[i] > max) max = arr[i];
    }
    return { min, max, range: max - min };
  }

  function rangeOf(arr) {
    return minMaxOf(arr).range;
  }

  function average(arr) {
    if (!arr || !arr.length) return 0;
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i];
    return sum / arr.length;
  }

  function computeRomMetrics(buffer, template, primaryJoint, executionMode, rules) {
    const candidateJoints = [];
    if (executionMode === "unilateral_right" && primaryJoint.startsWith("left_")) {
      candidateJoints.push(primaryJoint.replace("left_", "right_"));
    } else if (executionMode === "unilateral_left" && primaryJoint.startsWith("right_")) {
      candidateJoints.push(primaryJoint.replace("right_", "left_"));
    }
    candidateJoints.push(primaryJoint, "left_elbow", "right_elbow", "left_knee", "right_knee", "left_hip", "right_hip");

    let activeJoint = null;
    let liveVals = [];
    for (const key of candidateJoints) {
      const series = extractValidSeries(buffer, key);
      if (series.length >= 5) {
        activeJoint = key;
        liveVals = series;
        break;
      }
    }

    if (!activeJoint) {
      return {
        joint: primaryJoint,
        romDeg: 0,
        refRomDeg: 0,
        romRatio: null,
        romPct: null,
        romFault: "unknown",
        cue: null,
      };
    }

    const liveStats = minMaxOf(liveVals);
    const refCurve = template?.reference_angles?.[activeJoint] || [];
    const refStats = minMaxOf(refCurve);
    const refRomDeg = refStats.range > 1 ? refStats.range : null;
    const romRatio = refRomDeg ? liveStats.range / refRomDeg : null;
    const romPct = romRatio != null ? Math.round(romRatio * 100) : null;

    const minRatio = rules?.min_rom_ratio ?? 0.75;
    const maxRatio = rules?.max_rom_ratio ?? 1.35;

    let romFault = "ok";
    let cue = null;
    const label = JOINT_LABELS[activeJoint] || activeJoint.replace(/_/g, " ");

    if (romRatio != null && romRatio < minRatio) {
      romFault = "too_shallow";
      cue = `Increase ${label} range (${romPct}% of gold depth)`;
    } else if (romRatio != null && romRatio > maxRatio) {
      romFault = "too_deep";
      cue = `Control ${label} end-range (${romPct}% of gold depth)`;
    }

    return {
      joint: activeJoint,
      minDeg: Number(liveStats.min.toFixed(1)),
      maxDeg: Number(liveStats.max.toFixed(1)),
      romDeg: Number(liveStats.range.toFixed(1)),
      refRomDeg: refRomDeg != null ? Number(refRomDeg.toFixed(1)) : null,
      romRatio: romRatio != null ? Number(romRatio.toFixed(2)) : null,
      romPct,
      romFault,
      cue,
    };
  }

  function computeTempoMetrics(buffer, primaryJoint, tempoConfig) {
    const firstTs = buffer[0]?.ts;
    const lastTs = buffer[buffer.length - 1]?.ts;
    const durationMs =
      typeof firstTs === "number" && typeof lastTs === "number" && lastTs >= firstTs
        ? Math.round(lastTs - firstTs)
        : 0;

    // Locate turnaround frame (max excursion from start angle on primary joint)
    const series = [];
    for (let i = 0; i < buffer.length; i++) {
      const v = buffer[i]?.angles?.[primaryJoint];
      const ts = buffer[i]?.ts;
      if (typeof v === "number" && !Number.isNaN(v) && typeof ts === "number") {
        series.push({ v, ts });
      }
    }

    let eccentricMs = null;
    let concentricMs = null;
    let tempoRatio = null;
    let meanAngularVelDegPerSec = null;

    if (series.length >= 3 && durationMs > 0) {
      const startV = series[0].v;
      let peakIdx = 0;
      let peakDelta = -1;
      let totalAbsDelta = 0;

      for (let i = 1; i < series.length; i++) {
        const delta = Math.abs(series[i].v - startV);
        if (delta > peakDelta) {
          peakDelta = delta;
          peakIdx = i;
        }
        totalAbsDelta += Math.abs(series[i].v - series[i - 1].v);
      }

      eccentricMs = Math.max(0, Math.round(series[peakIdx].ts - series[0].ts));
      concentricMs = Math.max(0, Math.round(series[series.length - 1].ts - series[peakIdx].ts));
      tempoRatio = Number((eccentricMs / Math.max(concentricMs, 50)).toFixed(2));
      meanAngularVelDegPerSec = Number((totalAbsDelta / (durationMs / 1000)).toFixed(1));
    }

    const minRepMs = tempoConfig?.min_rep_ms ?? 1100;
    const maxRepMs = tempoConfig?.max_rep_ms ?? 12000;
    const minEccentricMs = tempoConfig?.min_eccentric_ms ?? 550;

    let tempoFault = "ok";
    let cue = null;

    if (durationMs > 0 && durationMs < minRepMs) {
      tempoFault = "too_fast";
      cue = `Slow down — rep took ${(durationMs / 1000).toFixed(1)}s`;
    } else if (eccentricMs != null && eccentricMs > 0 && eccentricMs < minEccentricMs) {
      tempoFault = "fast_eccentric";
      cue = `Control the lowering phase (${(eccentricMs / 1000).toFixed(1)}s)`;
    } else if (durationMs > maxRepMs) {
      tempoFault = "too_slow";
      cue = `Keep steady pace — rep took ${(durationMs / 1000).toFixed(1)}s`;
    }

    return {
      durationMs,
      eccentricMs,
      concentricMs,
      tempoRatio,
      meanAngularVelDegPerSec,
      tempoFault,
      cue,
    };
  }

  // Hard safety/alignment boundary rules (kept minimal so DTW curves drive everything else)
  function evaluateHardSafetyRules(frameBuffer, rules) {
    const cues = [];
    if (!rules || !frameBuffer.length) return cues;

    const getMin = (key) => {
      const vals = extractValidSeries(frameBuffer, key);
      return vals.length ? Math.min(...vals) : null;
    };

    if (rules.min_hip_angle != null) {
      const hips = [getMin("left_hip"), getMin("right_hip")].filter((v) => v != null);
      if (hips.length && Math.min(...hips) < rules.min_hip_angle) {
        const lastFrame = frameBuffer[frameBuffer.length - 1];
        const norm = lastFrame?.normLandmarks;
        if (norm && norm[11] && norm[23] && norm[27]) {
          const lineY = (norm[11].y + norm[27].y) * 0.5;
          if (norm[23].y > lineY + 0.03) {
            cues.push("Hips dropping — brace core and squeeze glutes");
          } else {
            cues.push("Lower your hips — keep a straight line");
          }
        } else {
          cues.push("Brace core — keep hips in a straight line");
        }
      }
    }

    if (rules.min_knee_angle != null) {
      const knees = [getMin("left_knee"), getMin("right_knee")].filter((v) => v != null);
      if (knees.length && Math.min(...knees) < rules.min_knee_angle) {
        cues.push("Keep legs straight — lock knees out");
      }
    }

    return cues;
  }

  // Generic, data-driven cue builder from ranked per-joint DTW errors
  function buildJointDeviationCues(jointErrors, score) {
    const cues = [];
    const JOINT_DEVIATION_THRESHOLD = 16.0; // weighted degree error threshold

    const sorted = Object.entries(jointErrors)
      .filter(([, info]) => info.weightedError >= JOINT_DEVIATION_THRESHOLD)
      .sort((a, b) => b[1].weightedError - a[1].weightedError);

    for (const [joint, info] of sorted.slice(0, 2)) {
      const label = JOINT_LABELS[joint] || joint.replace(/_/g, " ");
      const deltaAvg = info.liveAvg - info.refAvg;

      if (joint.endsWith("_symmetry") || joint === "torso_lateral_tilt") {
        cues.push(`Even out ${label} — avoid leaning or shifting sideways`);
      } else if (deltaAvg > 6) {
        cues.push(`Adjust ${label} — angle running too open/high`);
      } else if (deltaAvg < -6) {
        cues.push(`Adjust ${label} — angle running too closed/low`);
      } else {
        cues.push(`Control ${label} path — match the gold curve`);
      }
    }

    if (cues.length === 0 && score != null && score < 70) {
      cues.push("Form off gold path — slow down and match full range");
    }

    return cues;
  }

  class LiveDTWScorer {
    constructor(baseUrl = DEFAULT_BASE_URL) {
      this.baseUrl = baseUrl;
      this.templateData = null;
      this.activeView = null;
      this.frameBuffer = [];
      this.lastRepScore = null;
      this.lastCues = [];
      this.lastMode = "bilateral";
      this.lastRom = null;
      this.lastTempo = null;
      this.repHistory = [];
      this.sessionLog = [];

      // Isometric hold tracking (e.g., Plank)
      this.holdSeconds = 0;
      this.lastFrameTs = null;
      this.lastIsoEvalTs = 0;
      this.lastIsoLogTs = 0;
    }

    async loadExercise(slug) {
      this.reset();
      if (!slug) {
        this.templateData = null;
        return null;
      }
      try {
        const res = await fetch(`${this.baseUrl}/${slug}.json`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.templateData = await res.json();
        this.activeView = this.templateData.templates?.[0]?.view || null;
        return this.templateData;
      } catch (err) {
        console.warn(`Could not load gold_forms/${slug}.json:`, err);
        this.templateData = null;
        return null;
      }
    }

    reset() {
      this.frameBuffer = [];
      this.lastRepScore = null;
      this.lastCues = [];
      this.lastMode = "bilateral";
      this.lastRom = null;
      this.lastTempo = null;
      this.repHistory = [];
      this.sessionLog = [];
      this.holdSeconds = 0;
      this.lastFrameTs = null;
      this.lastIsoEvalTs = 0;
      this.lastIsoLogTs = 0;
    }

    isIsometric() {
      return this.templateData?.mode === "isometric";
    }

    _appendLogEntry(entry) {
      const timeStr = new Date().toLocaleTimeString([], { hour12: false });
      const fullEntry = { time: timeStr, ...entry };
      this.sessionLog.push(fullEntry);
      if (this.sessionLog.length > 100) {
        this.sessionLog.shift();
      }
      const romStr = fullEntry.rom?.romPct != null ? `ROM: ${fullEntry.rom.romPct}%` : "ROM: n/a";
      const tempoStr = fullEntry.tempo?.durationMs
        ? `Tempo: ${(fullEntry.tempo.durationMs / 1000).toFixed(1)}s (${fullEntry.tempo.tempoFault})`
        : "Tempo: n/a";
      console.log(
        `[DTW Log ${fullEntry.time}] ${fullEntry.label} | Score: ${fullEntry.score}% | Err: ${fullEntry.meanErrorDeg}° | ${romStr} | ${tempoStr} | View: ${fullEntry.view} | ${fullEntry.cues.length ? fullEntry.cues.join("; ") : "No cues"}`
      );
      return fullEntry;
    }

    pushFrame(angles, normLandmarks = null) {
      if (!angles || !this.templateData) return null;

      const now = performance.now();
      const dt = this.lastFrameTs ? Math.min(0.25, (now - this.lastFrameTs) / 1000) : 0;
      this.lastFrameTs = now;

      this.frameBuffer.push({ angles, normLandmarks, ts: now });
      if (this.frameBuffer.length > 180) {
        this.frameBuffer.shift();
      }

      if (this.isIsometric()) {
        if (this.frameBuffer.length >= 15 && now - this.lastIsoEvalTs >= 400) {
          this.lastIsoEvalTs = now;
          const windowSlice = this.frameBuffer.slice(-45);
          const result = this._scoreWindow(windowSlice);
          if (result) {
            this.lastRepScore = result.score;
            this.lastCues = result.cues;
            this.lastRom = result.rom;
            this.lastTempo = result.tempo;
            this.activeView = result.view;

            const hasCue = result.cues.length > 0;
            if (now - this.lastIsoLogTs >= 2500 || (hasCue && now - this.lastIsoLogTs >= 1200)) {
              this.lastIsoLogTs = now;
              this._appendLogEntry({
                label: `Hold @ ${this.holdSeconds.toFixed(1)}s`,
                score: result.score,
                meanErrorDeg: result.meanErrorDeg,
                view: result.view,
                mode: "isometric",
                rom: result.rom,
                tempo: result.tempo,
                cues: result.cues,
              });
            }
          }
        }

        if (this.lastRepScore !== null && this.lastRepScore >= 75 && this.lastCues.length === 0) {
          this.holdSeconds += dt;
        }

        return {
          mode: "isometric",
          score: this.lastRepScore,
          cues: this.lastCues,
          rom: this.lastRom,
          tempo: this.lastTempo,
          holdSeconds: Number(this.holdSeconds.toFixed(1)),
          view: this.activeView,
          log: this.sessionLog,
        };
      }

      return null;
    }

    scoreCompletedRep(repNumber = null) {
      if (!this.templateData || this.isIsometric() || this.frameBuffer.length < 8) {
        this.frameBuffer = [];
        return null;
      }

      const result = this._scoreWindow(this.frameBuffer);
      this.frameBuffer = [];

      if (result) {
        this.lastRepScore = result.score;
        this.lastCues = result.cues;
        this.lastMode = result.executionMode;
        this.lastRom = result.rom;
        this.lastTempo = result.tempo;
        this.activeView = result.view;
        this.repHistory.push(result);

        const repIdx = repNumber ?? this.repHistory.length;
        this._appendLogEntry({
          label: `Rep #${repIdx}`,
          score: result.score,
          meanErrorDeg: result.meanErrorDeg,
          view: result.view,
          mode: result.executionMode,
          rom: result.rom,
          tempo: result.tempo,
          cues: result.cues,
        });
      }
      return result;
    }

    _scoreWindow(buffer) {
      const templates = this.templateData.templates || [];
      if (!templates.length) return null;

      const baseWeights = { ...(this.templateData.weights || {}) };
      const primary = this.templateData.primary_joint || "left_elbow";

      let executionMode = "bilateral";
      if (primary.startsWith("left_")) {
        const rightPrimary = primary.replace("left_", "right_");
        const leftRom = rangeOf(extractValidSeries(buffer, primary));
        const rightRom = rangeOf(extractValidSeries(buffer, rightPrimary));
        const MIN_ACTIVE_ROM = 30;

        if (leftRom >= MIN_ACTIVE_ROM && rightRom < MIN_ACTIVE_ROM * 0.55) {
          executionMode = "unilateral_left";
        } else if (rightRom >= MIN_ACTIVE_ROM && leftRom < MIN_ACTIVE_ROM * 0.55) {
          executionMode = "unilateral_right";
        }
      }

      const activeWeights = {};
      for (const [joint, w] of Object.entries(baseWeights)) {
        if (executionMode === "unilateral_left") {
          if (joint.startsWith("right_") || joint.endsWith("_symmetry")) continue;
        } else if (executionMode === "unilateral_right") {
          if (joint.startsWith("left_") || joint.endsWith("_symmetry")) continue;
        }
        activeWeights[joint] = w;
      }

      let bestMatch = null;
      for (const tpl of templates) {
        let weightedErrorSum = 0;
        let weightSum = 0;
        const perJoint = {};

        for (const [joint, weight] of Object.entries(activeWeights)) {
          if (!weight || weight <= 0) continue;
          const refCurve = tpl.reference_angles?.[joint];
          if (!refCurve || !refCurve.length) continue;

          const liveVals = extractValidSeries(buffer, joint);
          if (liveVals.length < 5) continue;

          const resampledLive = resampleCurve(liveVals, refCurve.length);
          const dist = dtwDistance1D(resampledLive, refCurve, 0.25);

          weightedErrorSum += dist * weight;
          weightSum += weight;

          perJoint[joint] = {
            dist,
            weightedError: dist * weight,
            liveAvg: average(resampledLive),
            refAvg: average(refCurve),
          };
        }

        if (weightSum > 0) {
          const meanWeightedError = weightedErrorSum / weightSum;
          if (!bestMatch || meanWeightedError < bestMatch.meanWeightedError) {
            bestMatch = { template: tpl, view: tpl.view, meanWeightedError, perJoint };
          }
        }
      }

      if (!bestMatch) return null;

      const effectiveError = Math.max(0, bestMatch.meanWeightedError - 4.0);
      const rawScore = 100 - effectiveError * 3.2;
      const score = Math.max(0, Math.min(100, Math.round(rawScore)));

      const rom = computeRomMetrics(
        buffer,
        bestMatch.template,
        primary,
        executionMode,
        this.templateData.rules
      );
      const tempo = this.isIsometric()
        ? {
            durationMs: Math.round((buffer[buffer.length - 1]?.ts ?? 0) - (buffer[0]?.ts ?? 0)),
            eccentricMs: null,
            concentricMs: null,
            tempoRatio: null,
            meanAngularVelDegPerSec: null,
            tempoFault: "isometric",
            cue: null,
          }
        : computeTempoMetrics(buffer, primary, this.templateData.tempo);

      const safetyCues = evaluateHardSafetyRules(buffer, this.templateData.rules);
      const jointCues = buildJointDeviationCues(bestMatch.perJoint, score);
      const metricCues = [rom.cue, tempo.cue].filter(Boolean);
      const cues = [...safetyCues, ...metricCues, ...jointCues].slice(0, 2);

      return {
        score,
        cues,
        rom,
        tempo,
        view: bestMatch.view,
        executionMode,
        meanErrorDeg: Number(bestMatch.meanWeightedError.toFixed(1)),
      };
    }
  }

  return { LiveDTWScorer };
})();