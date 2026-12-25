"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import webConfig from "@/constants/common-env";
import { parseChangelog, type ReleaseInfo } from "@/lib/release";

const latestVersionUrl =
  `https://raw.githubusercontent.com/${webConfig.updateRepo}/main/VERSION`;
const latestChangelogUrl =
  `https://raw.githubusercontent.com/${webConfig.updateRepo}/main/CHANGELOG.md`;
const dockerWorkflowRunsUrl =
  `https://api.github.com/repos/${webConfig.updateRepo}/actions/workflows/docker-publish.yml/runs?per_page=10`;

export type DockerBuildState = "idle" | "checking" | "ready" | "building" | "failed" | "missing" | "error";

export type DockerBuildStatus = {
  state: DockerBuildState;
  htmlUrl?: string;
  updatedAt?: string;
};

type WorkflowRun = {
  head_branch?: string | null;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
  updated_at?: string | null;
};

function normalizeTag(version: string) {
  return version.trim().replace(/^v/i, "");
}

function resolveDockerBuildStatus(runs: WorkflowRun[], targetVersion: string): DockerBuildStatus {
  const normalizedTarget = normalizeTag(targetVersion);
  const matched = runs.find((run) => normalizeTag(String(run.head_branch || "")) === normalizedTarget);
  if (!matched) {
    return { state: "missing" };
  }
  const htmlUrl = matched.html_url || undefined;
  const updatedAt = matched.updated_at || undefined;
  const status = String(matched.status || "").toLowerCase();
  const conclusion = String(matched.conclusion || "").toLowerCase();
  if (status === "completed") {
    return {
      state: conclusion === "success" ? "ready" : "failed",
      htmlUrl,
      updatedAt,
    };
  }
  if (["queued", "in_progress", "waiting", "pending", "requested"].includes(status)) {
    return {
      state: "building",
      htmlUrl,
      updatedAt,
    };
  }
  return { state: "missing", htmlUrl, updatedAt };
}

function readLocalReleases(): ReleaseInfo[] {
  return JSON.parse(process.env.NEXT_PUBLIC_APP_RELEASES || "[]");
}

function toVersionParts(version: string) {
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : null;
}

function isNewerVersion(latestVersion: string, currentVersion: string) {
  const latest = toVersionParts(latestVersion);
  const current = toVersionParts(currentVersion);
  if (!latest || !current) return false;
  return latest.some(
    (value, index) =>
      value > current[index] &&
      latest.slice(0, index).every((part, prevIndex) => part === current[prevIndex]),
  );
}

export function useVersionCheck() {
  const currentVersion = webConfig.appVersion;
  const localReleases = useMemo(readLocalReleases, []);
  const [latestVersion, setLatestVersion] = useState(currentVersion);
  const [releases, setReleases] = useState<ReleaseInfo[]>(localReleases);
  const [checking, setChecking] = useState(false);
  const activeCheck = useRef<AbortController | null>(null);
  const [dockerBuild, setDockerBuild] = useState<DockerBuildStatus>({ state: "idle" });
  const [open, setOpen] = useState(false);
  const hasNewVersion = isNewerVersion(latestVersion, currentVersion);

  const checkLatestRelease = useCallback(
    async (showMessage = false) => {
      activeCheck.current?.abort();
      const controller = new AbortController();
      activeCheck.current = controller;
      const { signal } = controller;
      setChecking(true);
      setDockerBuild({ state: "idle" });
      try {
        const [versionResponse, changelogResponse] = await Promise.all([
          fetch(latestVersionUrl, { cache: "no-store", signal }),
          fetch(latestChangelogUrl, { cache: "no-store", signal }),
        ]);
        if (!versionResponse.ok || !changelogResponse.ok) throw new Error();
        const [version, changelog] = await Promise.all([
          versionResponse.text(),
          changelogResponse.text(),
        ]);
        if (signal.aborted) return;
        const resolvedVersion = version.trim() || currentVersion;
        setLatestVersion(resolvedVersion);
        if (changelog.trim()) setReleases(parseChangelog(changelog));

        if (isNewerVersion(resolvedVersion, currentVersion)) {
          setDockerBuild({ state: "checking" });
          try {
            const runsResponse = await fetch(dockerWorkflowRunsUrl, {
              cache: "no-store",
              headers: { Accept: "application/vnd.github+json" },
              signal,
            });
            if (!runsResponse.ok) throw new Error();
            const payload = (await runsResponse.json()) as { workflow_runs?: WorkflowRun[] };
            if (signal.aborted) return;
            const runs = Array.isArray(payload.workflow_runs) ? payload.workflow_runs : [];
            setDockerBuild(resolveDockerBuildStatus(runs, resolvedVersion));
          } catch {
            if (signal.aborted) return;
            setDockerBuild({ state: "error" });
          }
        }

        if (showMessage) toast.success("已获取最新版本信息");
      } catch {
        if (signal.aborted) return;
        setLatestVersion(currentVersion);
        setReleases(localReleases);
        if (showMessage) toast.error("获取最新版本信息失败");
      } finally {
        if (!signal.aborted) {
          activeCheck.current = null;
          setChecking(false);
        }
      }
    },
    [currentVersion, localReleases],
  );

  const openReleaseModal = () => {
    setOpen(true);
    void checkLatestRelease();
  };

  return {
    open,
    setOpen,
    openReleaseModal,
    latestVersion,
    releases,
    checking,
    dockerBuild,
    hasNewVersion,
    checkLatestRelease,
  };
}
