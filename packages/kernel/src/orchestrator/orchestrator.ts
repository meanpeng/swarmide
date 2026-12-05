/**
 * Backward-compatible entry point for the orchestrator engine.
 * Re-exports the thin `Coordinator` facade under its historical `Orchestrator` name.
 */
export { Coordinator, Coordinator as Orchestrator, type OrchestratorOptions } from './coordinator';
