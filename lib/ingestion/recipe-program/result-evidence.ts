import type { ProgramAuthority } from "../recipes/program-selection.ts";
import { verifyProgramCandidateEvidence } from "./candidate-evidence.ts";
import { verifyProgramDateEvidence } from "./date-evidence.ts";
import { verifyProgramLineupEvidence } from "./evidence.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

export function verifyProgramEvidence(
  value: unknown,
  document: RecipeProgramDocument,
  authority: ProgramAuthority,
) {
  if ("profile" in authority) return verifyProgramCandidateEvidence(value, document, authority);
  if ("artistPathPrefix" in authority)
    return verifyProgramLineupEvidence(value, document, authority);
  return verifyProgramDateEvidence(value, document, authority);
}
