import type { Project, Session } from "../types";
import { presentSummaryState } from "./summary-presentation";

export function selectRecapSession(
  sessions: readonly Session[],
): Session | null {
  return (
    sessions.find((session) => session.summary !== null) ??
    sessions[0] ??
    null
  );
}

export function buildRecap(
  project: Project,
  sessions: readonly Session[] = project.latestSession
    ? [project.latestSession]
    : [],
): string {
  const session = selectRecapSession(sessions);
  const summary = session?.summary;
  const stateSummary = summary
    ? presentSummaryState(summary) ??
      "Structured summary unavailable. Review the original conversation."
    : "The local index is available; the final summary is still pending.";
  const list = (items: string[] | undefined) =>
    items?.length ? items.map((item) => `- ${item}`).join("\n") : "- None";

  return `# Recap — ${project.name} (${project.client ?? "Internal"})
Last session: ${session?.endedAt ?? "Unknown"} · ${session?.tool ?? "Unknown"} · branch ${session?.gitBranch ?? "Unknown"}

## State
${stateSummary}

## Decisions made
${list(summary?.decisions)}

## Open items
${list(summary?.openItems)}

## Suggested next steps
${list(summary?.nextSteps)}

## Key files
${list(summary?.keyFiles)}

Continue from here. Verify the open items above before starting new work.`;
}

export function buildSessionRecap(
  project: Project,
  session: Session,
): string {
  return buildRecap(project, [session]);
}
