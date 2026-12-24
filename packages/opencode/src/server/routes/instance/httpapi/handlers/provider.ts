import { ProviderAuth } from "@/provider/auth"
import { Config } from "@/config/config"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Provider } from "@/provider/provider"
import { Auth } from "@/auth"

import { mapValues } from "remeda"
import { Effect, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { ProviderAuthApiError } from "../groups/provider"
import { ProviderV2 } from "@opencode-ai/core/provider"

function mapProviderAuthError<A, R>(self: Effect.Effect<A, ProviderAuth.Error, R>) {
  return self.pipe(
    Effect.mapError((error) => {
      if (error instanceof ProviderAuth.OauthMissing) {
        return new ProviderAuthApiError({ name: error._tag, data: { providerID: error.providerID } })
      }
      if (error instanceof ProviderAuth.OauthCodeMissing) {
        return new ProviderAuthApiError({ name: error._tag, data: { providerID: error.providerID } })
      }
      if (error instanceof ProviderAuth.OauthCallbackFailed) {
        return new ProviderAuthApiError({ name: error._tag, data: {} })
      }
      if (error instanceof ProviderAuth.ValidationFailed) {
        return new ProviderAuthApiError({ name: error._tag, data: { field: error.field, message: error.message } })
      }
      return new ProviderAuthApiError({ name: "BadRequest", data: {} })
    }),
  )
}

export const providerHandlers = HttpApiBuilder.group(InstanceHttpApi, "provider", (handlers) =>
  Effect.gen(function* () {
    const cfg = yield* Config.Service
    const provider = yield* Provider.Service
    const svc = yield* ProviderAuth.Service
    const authStore = yield* Auth.Service

    type Window = { seconds: number; remaining: number; reset: number }
    const getJson = async (url: string, headers: Record<string, string>) => {
      const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(8000) }).catch(
        () => undefined,
      )
      if (!response?.ok) return null
      return response.json().catch(() => null)
    }

    const codexQuota = Effect.fn("ProviderHttpApi.codexQuota")(function* () {
      const auth = yield* authStore.get("openai").pipe(Effect.orElseSucceed(() => undefined))
      if (auth?.type !== "oauth" || auth.expires <= Date.now()) return [] as Window[]
      return yield* Effect.promise(async () => {
        const data = (await getJson("https://chatgpt.com/backend-api/wham/usage", {
          Authorization: "Bearer " + auth.access,
          ...(auth.accountId && { "ChatGPT-Account-Id": auth.accountId }),
        })) as {
          rate_limit?: Record<string, { used_percent: number; limit_window_seconds: number; reset_at: number }>
        } | null
        const limit = data?.rate_limit
        return [limit?.primary_window, limit?.secondary_window].flatMap((w): Window[] =>
          w && Number.isFinite(w.used_percent) && Number.isFinite(w.limit_window_seconds) && Number.isFinite(w.reset_at)
            ? [{ seconds: w.limit_window_seconds, remaining: Math.max(0, 100 - w.used_percent), reset: w.reset_at }]
            : [],
        )
      })
    })

    // Kimi Code plan: 5-hour window plus monthly limits; the month shows the tighter of total/code.
    const kimiQuota = Effect.fn("ProviderHttpApi.kimiQuota")(function* (providerID: string, base: string) {
      const auth = yield* authStore.get(providerID).pipe(Effect.orElseSucceed(() => undefined))
      if (auth?.type !== "api") return [] as Window[]
      return yield* Effect.promise(async () => {
        const data = (await getJson(base + "/coding/v1/usages", { Authorization: "Bearer " + auth.key })) as {
          usages?: Record<string, { used_ratio?: number; reset_time?: string }>
        } | null
        const toWindow = (seconds: number, item?: { used_ratio?: number; reset_time?: string }): Window[] => {
          const reset = Date.parse(item?.reset_time ?? "") / 1000
          if (typeof item?.used_ratio !== "number" || !Number.isFinite(item.used_ratio) || !Number.isFinite(reset))
            return []
          return [{ seconds, remaining: Math.max(0, Math.round((1 - item.used_ratio) * 100)), reset }]
        }
        const usages = data?.usages
        const month = [
          ...toWindow(30 * 86400, usages?.limit_month_total),
          ...toWindow(30 * 86400, usages?.limit_month_code),
        ].sort((x, y) => x.remaining - y.remaining)[0]
        return [...toWindow(5 * 3600, usages?.limit_5h), ...(month ? [month] : [])]
      })
    })

    const quota = Effect.fn("ProviderHttpApi.quota")(function* (ctx: { query: { provider: string } }) {
      if (ctx.query.provider === "openai") return yield* codexQuota()
      if (ctx.query.provider === "kimi-code-plan-cn")
        return yield* kimiQuota(ctx.query.provider, "https://api.kimi.com")
      return [] as Window[]
    })

    const list = Effect.fn("ProviderHttpApi.list")(function* () {
      const config = yield* cfg.get()
      const all = yield* ModelsDev.Service.use((s) => s.get())
      const disabled = new Set(config.disabled_providers ?? [])
      const enabled = config.enabled_providers ? new Set(config.enabled_providers) : undefined
      const filtered: Record<string, (typeof all)[string]> = {}
      for (const [key, value] of Object.entries(all)) {
        if ((enabled ? enabled.has(key) : true) && !disabled.has(key)) filtered[key] = value
      }
      const connected = yield* provider.list()
      const credentials = yield* authStore.all().pipe(Effect.orDie)
      const providers = Object.assign(
        mapValues(filtered, (item) => Provider.fromModelsDevProvider(item)),
        connected,
      )
      return {
        all: Object.values(providers).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(providers),
        connected: Object.keys(providers).filter((id) => id in connected || credentials[id]),
      }
    })

    const auth = Effect.fn("ProviderHttpApi.auth")(function* () {
      return yield* svc.methods()
    })

    const authorize = Effect.fn("ProviderHttpApi.authorize")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      payload: ProviderAuth.AuthorizeInput
    }) {
      return yield* mapProviderAuthError(
        svc.authorize({
          providerID: ctx.params.providerID,
          method: ctx.payload.method,
          inputs: ctx.payload.inputs,
        }),
      )
    })

    const authorizeRaw = Effect.fn("ProviderHttpApi.authorizeRaw")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderAuth.AuthorizeInput))(body).pipe(
        Effect.mapError(() => new ProviderAuthApiError({ name: "BadRequest", data: {} })),
      )
      // Match legacy route behavior: when authorize() resolves without a
      // result (e.g. no further redirect), serialize as JSON `null` instead
      // of an empty body so clients can `.json()` parse the response.
      const result = yield* authorize({ params: ctx.params, payload })
      return HttpServerResponse.jsonUnsafe(result ?? null)
    })

    const callback = Effect.fn("ProviderHttpApi.callback")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      payload: ProviderAuth.CallbackInput
    }) {
      yield* mapProviderAuthError(
        svc.callback({
          providerID: ctx.params.providerID,
          method: ctx.payload.method,
          code: ctx.payload.code,
        }),
      )
      return true
    })

    return handlers
      .handle("quota", quota)
      .handle("list", list)
      .handle("auth", auth)
      .handleRaw("authorize", authorizeRaw)
      .handle("callback", callback)
  }),
)
