import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export default {
  generateBuildId() {
    const inputs = readFileSync(new URL("./academic-inputs.json", import.meta.url));
    return createHash("sha256").update(inputs).digest("hex").slice(0, 24);
  },
};
