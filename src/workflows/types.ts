export type FixtureTier = 'tier0' | 'tier1' | 'tier2' | 'legacy';

export interface CaptureSanity {
  viewport?: string;
  dpr?: number;
  layout_shift?: number;
  overflow_px?: number;
  contrast_samples?: number | number[];
  fonts_ready?: boolean;
  state_ready?: boolean;
  page_errors?: number;
  broken_images?: number;
  failed_assets?: number;
  horizontal_overflow?: boolean;
  leaked_tokens?: string[];
  capture_error?: string;
  retries?: number;
  notes?: string;
}

export interface EvidenceScreen {
  screen_id: string;
  filename?: string;
  path: string;
  shell: string;
  domain: string;
  theme: 'dark' | 'light' | 'system';
  viewport: string;
  profile?: 'A' | 'B';
  ready_selector?: string;
  source_paths?: string[];
  carried_forward?: boolean;
  sanity?: CaptureSanity;
  mapped_lifecycle_probes?: string[];
  mapped_motion_probes?: string[];
  mapped_flows?: string[];
}

export interface EvidenceManifest {
  schema_version: '2.0';
  fixture_paths?: string[];
  run_id?: string;
  generated_at: string;
  tier: FixtureTier;
  adapter?: string;
  lane_metrics?: {
    capture_ms?: number;
    concurrency?: number;
    retried_screens?: number;
    failed_screens?: number;
    carried_forward_screens?: number;
  };
  screens: EvidenceScreen[];
  lifecycle_report?: string | null;
  motion_report?: string | null;
  filmstrips?: string[];
  flows_report?: string | null;
  flow_shots?: string[];
}

export type Severity = 'P0' | 'P1' | 'P2';

export type Origin = 'product' | 'fixture' | 'unknown';

export type TracedOrigin = 'product' | 'fixture' | 'unknown' | 'false_positive';

export interface BlindDefect {
  defect_id: string;
  severity: Severity;
  screen_ids: string[];
  zone: string;
  summary: string;
  visual_evidence: string;
  rule_tag: string;
}

export interface TracedDefect {
  defect_id: string;
  severity: Severity;
  origin: TracedOrigin;
  screen_ids: string[];
  zone: string;
  summary: string;
  file_line: string;
  fix_hint: string;
  rule_tag: string;
}

export interface VisualFlaw {
  severity: Severity;
  zone: string;
  detail: string;
  rule_tag: string;
}

export interface P1ScreenEval {
  screen_id: string;
  d1_restraint: number;
  d2_craft: number;
  d3_parity: number;
  d4_ergonomics: number;
  d5_micro: number;
  zones_inspected: Record<string, string>;
  flaws: VisualFlaw[];
  strengths: string[];
  cited_rules: string[];
  cap_triggered: boolean;
}

export interface PanelIssue {
  issue_id: string;
  severity: Severity;
  origin: Origin;
  probe_id: string;
  screen_ids: string[];
  summary: string;
  file_line: string;
  fix_hint: string;
  rule_tag: string;
}

export interface P1VisualSlice {
  slice_id: string;
  screens: P1ScreenEval[];
  cross_screen_notes: string[];
  rubrics_loaded: string[];
}

export interface P1Calibration {
  adjustments: {
    screen_id: string;
    delta: number;
    reason: string;
  }[];
  cross_shell_findings: string[];
  parity_summary: string;
}

export interface MicroVerdict {
  screen_id: string;
  micro_score: number;
  status: 'pass' | 'needs_work' | 'blocked';
  summary: string;
}

export interface P2BlindPhase1 {
  slice_id: string;
  screen_verdicts: MicroVerdict[];
  defects: BlindDefect[];
  rubrics_loaded: string[];
}

export interface P2TracePhase2 {
  slice_id: string;
  traced_defects: TracedDefect[];
}

export interface ProbeResult {
  probe_id: string;
  status: 'PASS' | 'WARN' | 'FAIL' | 'BLOCKER' | 'UNTESTED';
  score: number;
  mapped_screens: string[];
  notes: string;
}

export interface P3Lifecycle {
  dimension_score: number;
  probe_results: ProbeResult[];
  issues: PanelIssue[];
  rubrics_loaded: string[];
}

export interface P4Motion {
  dimension_score: number;
  probe_results: ProbeResult[];
  reduced_motion_pass: boolean;
  filmstrips_inspected: string[];
  issues: PanelIssue[];
  rubrics_loaded: string[];
}

export interface FlowResult {
  flow_id: string;
  status: 'PASS' | 'WARN' | 'FAIL' | 'BLOCKER' | 'UNTESTED';
  score: number;
  mapped_screens: string[];
  notes: string;
}

export interface P5Usability {
  dimension_score: number;
  nielsen_score_40: number;
  cognitive_load_flags: number;
  flow_results: FlowResult[];
  issues: PanelIssue[];
  rubrics_loaded: string[];
}

export interface FixWorkerResult {
  worker_id: string;
  status: 'done' | 'partial' | 'blocked';
  files_changed: string[];
  defects_addressed: string[];
  spec_items_addressed: string[];
  notes: string;
}

export type Panel = 'P1' | 'P2' | 'P3' | 'P4' | 'P5';
export type PanelInput = Panel | 'visual' | 'micro' | 'lifecycle' | 'motion' | 'usability';
export type Profile = 'A' | 'B';
export type PanelScores = Partial<Record<Panel, number>>;
export type Command = string | string[];
export type LaneEntry =
  | Command
  | { cmd: Command; panels?: PanelInput[]; supports_only?: boolean; supports_panels?: boolean };
export interface FixtureLanes {
  parallel: LaneEntry[];
  serial: LaneEntry[];
}
export interface ProjectProfile {
  schema_version: '2.0';
  fixture_tier: FixtureTier;
  fixture_lanes: FixtureLanes;
  fast_gate_cmds: Command[];
  final_gate_cmds: Command[];
  redlines: string[];
  shared_globs: string[];
  dirty_baseline_snapshot: string[];
}
export interface StopGate {
  mode: 'average' | 'per_screen';
  threshold: number;
}
export interface ScoredScreen extends EvidenceScreen {
  status?: 'pass' | 'work' | 'blocked';
  blocked_by?: string[];
  panel_scores: PanelScores;
  weights: PanelScores;
  composite: number;
  product_p0: number;
  product_p1: number;
  fixture_blockers: number;
  unknown_blockers: number;
  directly_touched?: boolean;
  flow_blocker_count?: number;
}
export interface ScoredIssue {
  zone?: string;
  panel: Panel;
  origin: TracedOrigin;
  severity: Severity;
  screen_ids: string[];
  summary: string;
  rule_tag: string;
  file_line?: string;
  fix_hint?: string;
}
export interface Blocker {
  code: 'p2_blocked' | 'panel_blocker' | 'removed_screens' | 'state_not_ready' | 'capture_error' | 'missing_probe_evidence';
  panel?: Panel;
  subject: string;
  detail?: string;
}
export interface Scorecard {
  enabled_panels: Panel[];
  screens: ScoredScreen[];
  global_average: number;
  median: number;
  pass_count: number;
  score_pass_count?: number;
  screen_pass_count?: number;
  per_shell: Record<string, number>;
  per_theme: Record<string, number>;
  parity_delta: number | null;
  parity_warning: boolean;
  product_issues: ScoredIssue[];
  fixture_issues: ScoredIssue[];
  unattributed_issues: ScoredIssue[];
  false_positive_issues: ScoredIssue[];
  product_p0: number;
  fixture_p0: number;
  unknown_p0: number;
  false_positive_count: number;
  stop_gate: StopGate;
  blocker_reasons: string[];
  blockers?: Blocker[];
  stop_gate_passed: boolean;
  plateau_triggered: boolean;
  delta: number | null;
}
export interface PruningPlan {
  shared_layer_touched: boolean;
  pruned_screens: string[];
  pruned_panels: Panel[];
  retained_screens: string[];
}
export type SessionMode = 'new' | 'audit' | 'polish' | 'resume' | 'spot' | 'anchor';
export interface PublishReceipt {
  generation: number;
  parent_generation: number;
  change_id: string;
  run_id: string | null;
  final_round: number;
  final_gate: { cmds: Command[]; passed_at: string } | null;
  evidence: Record<string, string>;
  artifacts: { path: string; sha256: string }[];
}
export interface ArchiveResult {
  baseline_dir: string;
  manifest: EvidenceManifest;
  removed_rounds: string[];
  receipt: PublishReceipt;
}
export interface SessionState {
  locale?: string;
  archived_round?: number;
  anchor_pending?: boolean;
  parent_generation?: number;
  project_root: string;
  change_id: string;
  mode: SessionMode;
  panels: Panel[];
  auto: boolean;
  max_rounds: number;
  round_index: number;
  stop_gate: StopGate;
  profile: ProjectProfile;
}
export interface RoundState {
  evidence_schema?: number;
  evidence_digest?: string;
  request_digest?: string;
  capture_tasks?: ReturnType<typeof import('./session.js').packet>[];
  calibration_slices?: P1VisualSlice[];
  trace_workspace_key?: string;
  generated_paths?: string[];
  run_id: string;
  round_index: number;
  manifest: EvidenceManifest;
  pruning_plan?: PruningPlan;
  scorecard?: Scorecard;
  step: 'capture' | 'beat1' | 'trace' | 'finalize' | 'done';
}
export interface McpStepResponse<T = unknown> {
  next_action: string;
  message?: string;
  data?: T;
}
interface ProjectInput {
  project_root: string;
  change_id?: string;
}
export type FrontbuildSessionInput = ProjectInput &
  (
    | {
        action: 'start';
        locale?: string;
        mode?: SessionMode;
        panels?: PanelInput[];
        auto?: boolean;
        max_rounds?: number;
        stop_gate?: StopGate;
        fixture_tier?: FixtureTier;
        fixture_lanes?: FixtureLanes;
        fast_gate_cmds?: Command[];
        final_gate_cmds?: Command[];
        redlines?: string[];
      }
    | { action: 'status' }
    | {
        action: 'import' | 'import_legacy';
        style_anchor_path: string;
        baseline_doc_path?: string;
        roadmap_doc_path?: string;
        shots_dir?: string;
      }
  );
export type FrontbuildAnchorInput = ProjectInput &
  (
    | { action: 'brief'; brief: string | Record<string, unknown> }
    | {
        action: 'design_search';
        query: string;
        project_name?: string;
        domain?: string;
        stack?: string;
        max_results?: number;
      }
    | { action: 'concept_seed'; mode: 'operate' | 'persuade' | 'read' | 'experience'; scope?: string }
    | ({ action: 'visual_picker'; wait?: boolean; answer?: { optionId: string; rerollRegister?: string }; reroll_register?: 'plain' | 'safer' | 'bolder' } & (
        | { key: string; mocks_dir?: string; payload_path?: string }
        | { key?: string; mocks_dir: string; payload_path: string }
      ))
    | ({ action: 'freeze'; design_md?: string } & (
        | { style_anchor_md: string }
        | { style_anchor_path: string }
      ))
  );
export interface FrontbuildCaptureInput extends ProjectInput {
  enabled_panels?: PanelInput[];
  declared_screens?: (string | { screen_id: string })[];
  enable_pruning?: boolean;
  max_per_slice?: number;
  max_concurrency?: number;
  round_index?: number;
  manifest_path?: string;
  fixture_lanes?: FixtureLanes;
  changed_files?: string[];
  expected_changed?: string[];
  artifact_dir?: string;
}
export type FrontbuildJudgeInput = ProjectInput & {
  round_index?: number;
  run_id: string;
  calibrate?: boolean;
} & (
    | { step: 'beat1'; p2?: P2BlindPhase1[]; p3?: P3Lifecycle; p4?: P4Motion; p5?: P5Usability }
    | { step: 'trace'; evidence_key: string; p2_traced: P2TracePhase2[] }
    | { step: 'finalize'; calibration: P1Calibration; p1_slices?: P1VisualSlice[] }
    | { step: 'finalize'; p1_slices: P1VisualSlice[]; calibration?: P1Calibration }
  );
export interface FixWorker {
  worker_id: string;
  owned_files: string[];
  tasks?: string[];
  instructions?: string;
}
export type FrontbuildFixGateInput = ProjectInput & { round_index?: number } & (
    | { action: 'prepare'; wave_a?: FixWorker; wave_b?: FixWorker[] }
    | { action: 'verify'; results: FixWorkerResult[] }
  );
export type FrontbuildFinishInput = ProjectInput &
  (
    | {
        action: 'spot_verify';
        screen_ids: string[];
        artifact_dir?: string;
        capture_cmd?: Command;
        before_manifest?: string;
        after_manifest?: string;
        round_index?: number;
      }
    | {
        action: 'archive';
        user_decision?: 'approve';
        final_round_dir?: string;
        allow_superseded?: boolean;
        run_final_gate?: boolean;
        remaining_roadmap_md?: string;
        artifact_dir?: string;
      }
  );
export interface McpToolInputs {
  frontbuild_session: FrontbuildSessionInput;
  frontbuild_anchor: FrontbuildAnchorInput;
  frontbuild_capture: FrontbuildCaptureInput;
  frontbuild_judge: FrontbuildJudgeInput;
  frontbuild_fix_gate: FrontbuildFixGateInput;
  frontbuild_finish: FrontbuildFinishInput;
}
