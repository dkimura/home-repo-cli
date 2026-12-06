import { readFile } from "node:fs/promises";

import { z } from "zod/v4";

export const enoentErrorSchema = z.object({
  code: z.literal("ENOENT"),
});

/**
 * Read a UTF-8 file, returning null only when the path does not exist (ENOENT).
 */
export const readFileIfExists = async (filePath: string) => {
  try {
    return await readFile(filePath, "utf-8");
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return null;
    }

    throw error;
  }
};
