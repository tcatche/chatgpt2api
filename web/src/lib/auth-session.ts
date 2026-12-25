"use client";

import { login } from "@/lib/api";
import { clearStoredAuthSession, getStoredAuthSession, setStoredAuthSession, type StoredAuthSession } from "@/store/auth";

const AUTH_VALIDATION_TTL_MS = 2 * 60 * 1000;

let validationGeneration = 0;
let validatedCache: { key: string; session: StoredAuthSession; expiresAt: number } | null = null;
let inflightValidation: { key: string; generation: number; promise: Promise<StoredAuthSession | null> } | null = null;

export function invalidateValidatedAuthSession() {
  validationGeneration += 1;
  validatedCache = null;
  inflightValidation = null;
}

export async function getValidatedAuthSession(): Promise<StoredAuthSession | null> {
  const generation = validationGeneration;
  const storedSession = await getStoredAuthSession();
  if (!storedSession || generation !== validationGeneration) {
    if (!storedSession) validatedCache = null;
    return null;
  }

  const now = Date.now();
  if (validatedCache && validatedCache.key === storedSession.key && validatedCache.expiresAt > now) {
    return validatedCache.session;
  }

  if (
    inflightValidation &&
    inflightValidation.key === storedSession.key &&
    inflightValidation.generation === generation
  ) {
    return inflightValidation.promise;
  }

  const key = storedSession.key;
  let currentPromise: Promise<StoredAuthSession | null> | null = null;
  currentPromise = (async () => {
    try {
      const data = await login(key);
      const current = await getStoredAuthSession();
      if (generation !== validationGeneration || current?.key !== key) {
        return null;
      }
      const nextSession: StoredAuthSession = {
        key,
        role: data.role,
        subjectId: data.subject_id,
        name: data.name,
      };
      await setStoredAuthSession(nextSession);
      if (generation !== validationGeneration) {
        return null;
      }
      validatedCache = {
        key,
        session: nextSession,
        expiresAt: Date.now() + AUTH_VALIDATION_TTL_MS,
      };
      return nextSession;
    } catch {
      const current = await getStoredAuthSession();
      if (generation !== validationGeneration || current?.key !== key) {
        return null;
      }
      validatedCache = null;
      await clearStoredAuthSession();
      return null;
    } finally {
      if (inflightValidation?.promise === currentPromise) {
        inflightValidation = null;
      }
    }
  })();

  inflightValidation = { key, generation, promise: currentPromise };
  return currentPromise;
}
