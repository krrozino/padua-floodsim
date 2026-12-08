import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { AnaSession, AnaSessionStore } from "./providers/anaAdapter.ts";

const SEALED_SESSION_FILENAME = "ana-session.sealed.json";
const EPHEMERAL_KEY_FILENAME = "ana-session.key";
const SESSION_INFO = Buffer.from("padua-floodsim-local-ana-session-v1", "utf8");
const SESSION_SALT = Buffer.from("padua-floodsim-local-session-salt-v1", "utf8");
const SESSION_AAD = Buffer.from("padua-floodsim-local-ana-session-aad-v1", "utf8");
const MIN_SECRET_LENGTH = 16;

interface SealedSessionEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ciphertext: string;
  expiresAt: number;
}

function isSealedEnvelope(value: unknown): value is SealedSessionEnvelope {
  if (!value || typeof value !== "object") return false;
  const env = value as Partial<SealedSessionEnvelope>;
  return (
    env.v === 1 &&
    typeof env.iv === "string" &&
    typeof env.tag === "string" &&
    typeof env.ciphertext === "string" &&
    typeof env.expiresAt === "number" &&
    Number.isFinite(env.expiresAt)
  );
}

function deriveAesKey(keyMaterial: Buffer): Buffer {
  const raw = hkdfSync("sha256", keyMaterial, SESSION_SALT, SESSION_INFO, 32);
  return Buffer.from(raw);
}

export function createLocalSealedSessionStore(
  localDataDir: string,
  options?: {
    secret?: string;
    env?: Readonly<Record<string, string | undefined>>;
    now?: () => number;
  },
): AnaSessionStore {
  if (!localDataDir || !isAbsolute(localDataDir)) {
    throw new Error("FLOODSIM_LOCAL_DATA_DIR must be an absolute path");
  }

  const env = options?.env ?? process.env;
  if (Boolean(env.VERCEL?.trim() || env.VERCEL_ENV?.trim())) {
    throw new Error("Local file session store is disabled on Vercel serverless runtime");
  }
  const now = options?.now ?? Date.now;
  const explicitSecret = options?.secret ?? env.FLOODSIM_ANA_SESSION_SECRET;

  if (explicitSecret !== undefined && explicitSecret !== "") {
    if (explicitSecret.trim().length < MIN_SECRET_LENGTH) {
      throw new Error("ANA session secret is too short");
    }
  }

  const sealedPath = join(localDataDir, SEALED_SESSION_FILENAME);
  const keyFilePath = join(localDataDir, EPHEMERAL_KEY_FILENAME);

  async function resolveEncryptionKey(): Promise<Buffer> {
    if (explicitSecret !== undefined && explicitSecret !== "") {
      return deriveAesKey(Buffer.from(explicitSecret, "utf8"));
    }

    await mkdir(localDataDir, { recursive: true, mode: 0o700 });
    try {
      const existing = (await readFile(keyFilePath, "utf8")).trim();
      if (existing.length >= MIN_SECRET_LENGTH) {
        return deriveAesKey(Buffer.from(existing, "utf8"));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    const generated = randomBytes(32).toString("base64url");
    try {
      await writeFile(keyFilePath, `${generated}\n`, { flag: "wx", mode: 0o600 });
      return deriveAesKey(Buffer.from(generated, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const existing = (await readFile(keyFilePath, "utf8")).trim();
        if (existing.length >= MIN_SECRET_LENGTH) {
          return deriveAesKey(Buffer.from(existing, "utf8"));
        }
      }
      throw error;
    }
  }

  return {
    async load(): Promise<AnaSession | null> {
      let rawText: string;
      try {
        rawText = await readFile(sealedPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }

      let envelope: unknown;
      try {
        envelope = JSON.parse(rawText);
      } catch {
        return null;
      }

      if (!isSealedEnvelope(envelope) || envelope.expiresAt <= now()) {
        return null;
      }

      try {
        const key = await resolveEncryptionKey();
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          Buffer.from(envelope.iv, "base64url"),
        );
        decipher.setAAD(SESSION_AAD);
        decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
          decipher.final(),
        ]).toString("utf8");
        const parsed = JSON.parse(plain) as Partial<AnaSession>;
        if (
          typeof parsed.token !== "string" ||
          parsed.token.length === 0 ||
          typeof parsed.expiresAt !== "number" ||
          !Number.isFinite(parsed.expiresAt) ||
          parsed.expiresAt <= now()
        ) {
          return null;
        }
        return { token: parsed.token, expiresAt: parsed.expiresAt };
      } catch {
        return null;
      }
    },

    async ensureWritable(): Promise<void> {
      await mkdir(localDataDir, { recursive: true, mode: 0o700 });
      const nonce = randomBytes(12).toString("base64url");
      const probePath = join(localDataDir, `.ana-session.probe.${randomUUID()}`);
      try {
        await writeFile(probePath, JSON.stringify({ v: 1, nonce }), {
          flag: "wx",
          mode: 0o600,
        });
        const readBack = JSON.parse(await readFile(probePath, "utf8")) as {
          v?: unknown;
          nonce?: unknown;
        };
        if (readBack?.v !== 1 || readBack?.nonce !== nonce) {
          throw new Error("ANA local session store is not writable");
        }
      } finally {
        await unlink(probePath).catch(() => undefined);
      }
    },

    async save(session: AnaSession): Promise<void> {
      await mkdir(localDataDir, { recursive: true, mode: 0o700 });
      const key = await resolveEncryptionKey();
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(SESSION_AAD);
      const ciphertext = Buffer.concat([
        cipher.update(
          JSON.stringify({ token: session.token, expiresAt: session.expiresAt }),
          "utf8",
        ),
        cipher.final(),
      ]);
      const envelope: SealedSessionEnvelope = {
        v: 1,
        iv: iv.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
        ciphertext: ciphertext.toString("base64url"),
        expiresAt: session.expiresAt,
      };
      const tmpPath = `${sealedPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, JSON.stringify(envelope), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(tmpPath, sealedPath);
      } finally {
        await unlink(tmpPath).catch(() => undefined);
      }
    },

    async clear(): Promise<void> {
      await unlink(sealedPath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      });
    },
  };
}
