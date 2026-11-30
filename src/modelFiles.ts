// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// Which model files may be imported. Pickle-based formats are refused on purpose: loading a pickle
// runs arbitrary code, so scikit-learn, XGBoost and LightGBM pickles are never accepted.
import * as path from "path";
import { ImportModelParams } from "./protocol";

export type ModelKind = { ok: true; ext: string } | { ok: false; reason: string };

const SUPPORTED = [".onnx", ".tflite", ".keras", ".h5", ".pt2"];
const PICKLE = new Set([".pkl", ".pickle", ".joblib", ".sav", ".model", ".skops"]);

export function classifyModelFile(file: string): ModelKind {
  const ext = path.extname(file).toLowerCase();
  if (SUPPORTED.includes(ext)) {
    return { ok: true, ext };
  }
  if (PICKLE.has(ext)) {
    return {
      ok: false,
      reason: `${ext} files are pickles (scikit-learn, XGBoost, LightGBM and similar). They are not accepted: loading a pickle can run arbitrary code. Export the model to ONNX instead.`,
    };
  }
  if (ext === ".safetensors") {
    return {
      ok: false,
      reason: "A .safetensors file holds weights only, not the model. Export the model itself (ONNX, or torch.export to .pt2), or import it in Python with siliconize.ml.from_torch(model, ..., weights=path).",
    };
  }
  return { ok: false, reason: `Unsupported model format "${ext}". Supported: ${SUPPORTED.join(", ")}.` };
}

export function isCalibrationFile(file: string): boolean {
  return [".npy", ".csv"].includes(path.extname(file).toLowerCase());
}

export function defaultOutName(model: string): string {
  const base = path.basename(model, path.extname(model)).replace(/[^A-Za-z0-9_]/g, "_");
  return `${/^[0-9]/.test(base) ? "m_" : ""}${base}_fpga.py`;
}

/** The import_model request, or the reason the file is refused (before anything is sent). */
export function buildImportParams(opts: {
  model: string;
  out: string;
  calib?: string;
  labels?: string;
}): { ok: true; params: ImportModelParams } | { ok: false; reason: string } {
  const kind = classifyModelFile(opts.model);
  if (!kind.ok) {
    return kind;
  }
  if (!opts.calib) {
    return { ok: false, reason: "Calibration data is needed: a .npy or .csv file of example inputs decides the integer scales." };
  }
  for (const f of [opts.calib, opts.labels]) {
    if (f && !isCalibrationFile(f)) {
      return { ok: false, reason: "Calibration data and labels must be .npy or .csv files." };
    }
  }
  return { ok: true, params: { path: opts.model, out: opts.out, calib: opts.calib, ...(opts.labels ? { labels: opts.labels } : {}) } };
}
