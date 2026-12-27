import bcrypt from "bcryptjs";
import { z } from "zod";
import { error } from "@/lib/api";

export const newPassword = z.string().min(12);

/** bcrypt ignores everything after 72 bytes, so a longer password would be cut without notice. */
export function refuseLongPassword(password: string) {
  return bcrypt.truncates(password) ? error("The password is longer than 72 bytes.") : null;
}
