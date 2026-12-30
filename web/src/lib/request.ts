import axios, {AxiosError, type AxiosRequestConfig} from "axios";

import webConfig from "@/constants/common-env";
import { invalidateValidatedAuthSession } from "@/lib/auth-session";
import {clearStoredAuthSession, getStoredAuthKey} from "@/store/auth";

type RequestConfig = AxiosRequestConfig & {
    redirectOnUnauthorized?: boolean;
};

export type ApiError = Error & { status?: number; detail?: unknown };

type ErrorPayload = {
    detail?: string | { error?: string | { message?: string } } | Array<{ msg?: unknown; message?: unknown }>;
    error?: string | { message?: string };
    message?: string;
};

function errorMessageFromValue(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    // FastAPI 校验失败返回的是数组：[{ type, loc, msg, input }]，只取 msg 拼成一句可读文案。
    if (Array.isArray(value)) {
        return value
            .map((item) => errorMessageFromValue(item))
            .filter(Boolean)
            .join("；");
    }
    if (!value || typeof value !== "object") {
        return "";
    }

    const item = value as { msg?: unknown; message?: unknown; error?: unknown };
    if (typeof item.msg === "string") {
        return item.msg;
    }
    if (typeof item.message === "string") {
        return item.message;
    }
    return errorMessageFromValue(item.error);
}

export const request = axios.create({
    baseURL: webConfig.apiUrl.replace(/\/$/, ""),
});

request.interceptors.request.use(async (config) => {
    const nextConfig = {...config};
    const authKey = await getStoredAuthKey();
    const headers = {...(nextConfig.headers || {})} as Record<string, string>;
    if (authKey && !headers.Authorization) {
        headers.Authorization = `Bearer ${authKey}`;
    }
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-expect-error
    nextConfig.headers = headers;
    return nextConfig;
});

request.interceptors.response.use(
    (response) => response,
    async (error: AxiosError<ErrorPayload>) => {
        const status = error.response?.status;
        const shouldRedirect = (error.config as RequestConfig | undefined)?.redirectOnUnauthorized !== false;
        if (status === 401 && shouldRedirect && typeof window !== "undefined") {
            const reqHeaders = error.config?.headers as Record<string, unknown> | undefined;
            const rawAuth = String(reqHeaders?.Authorization || reqHeaders?.authorization || "").trim();
            const failedKey = rawAuth.toLowerCase().startsWith("bearer ") ? rawAuth.slice(7).trim() : "";
            const currentKey = await getStoredAuthKey();
            // 仅当 401 属于当前登录账号（或本地已无密钥）时清会话，避免旧账号延迟 401 误清新账号
            if (currentKey && failedKey !== currentKey) {
                return Promise.reject(new Error("登录状态已切换"));
            }
            // Avoid redirect loop — only redirect if not already on /login
            if (!window.location.pathname.startsWith("/login")) {
                invalidateValidatedAuthSession();
                await clearStoredAuthSession();
                window.location.replace("/login");
                // Return a never-resolving promise to prevent further error handling
                // while the browser navigates away
                return new Promise(() => {});
            }
        }

        const payload = error.response?.data;
        const message =
            errorMessageFromValue(payload?.detail) ||
            errorMessageFromValue(payload?.error) ||
            payload?.message ||
            error.message ||
            `请求失败 (${status || 500})`;
        const err: ApiError = Object.assign(new Error(message), { status, detail: payload?.detail });
        return Promise.reject(err);
    },
);

type RequestOptions = {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    redirectOnUnauthorized?: boolean;
};

export async function httpRequest<T>(path: string, options: RequestOptions = {}) {
    const {method = "GET", body, headers, redirectOnUnauthorized = true} = options;
    const config: RequestConfig = {
        url: path,
        method,
        data: body,
        headers,
        redirectOnUnauthorized,
    };
    const response = await request.request<T>(config);
    return response.data;
}
