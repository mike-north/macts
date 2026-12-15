/**
 * Built-in MCP capability-discovery tool.
 *
 * Exposes a single MCP tool — `macts__capabilities__discover` — that lets an
 * agent ask "is there a typed capability for this intent?" and get a focused,
 * context-window-friendly answer plus the snippet to call each match, without
 * loading every app's tools into context. This is the MCP counterpart of
 * `macts capabilities search` / `inspect`.
 *
 * The tool is domain-agnostic: it operates on a {@link CapabilityRegistry} and a
 * {@link GovernanceFilter}, with no macOS-specific assumptions, so a future
 * non-macOS provider's registry plugs in unchanged.
 *
 * Discovery runs no operation, so it is a host tool ({@link McpHostTool}),
 * served beside the operation tools with `withHostTools`, and never passes
 * through `runtime.invoke`. Calling a capability it returns does.
 *
 * @packageDocumentation
 */

import {
  resolveDiscoveryLimit,
  governedDiscoverySearch,
  inspectCapability,
  ALLOW_ALL_GOVERNANCE,
  type CapabilityRegistry,
  type GovernanceFilter,
} from '@macts/core'
import type { McpHostTool } from './adapter/host-tools.js'
import type { McpToolInputSchema } from './adapter/adapter.js'

/**
 * Name of the built-in discovery tool.
 * @public
 */
export const DISCOVERY_TOOL_NAME = 'macts__capabilities__discover'

/** Default number of results returned by the discovery tool. */
const DEFAULT_DISCOVERY_LIMIT = 8

/** Input schema for the discovery tool. */
const DISCOVERY_INPUT_SCHEMA: McpToolInputSchema = {
  type: 'object',
  properties: {
    intent: {
      type: 'string',
      description: 'Free-text description of what you want to do (e.g. "create a calendar event").',
    },
    capability: {
      type: 'string',
      description:
        'Optional exact capability name to inspect (e.g. "calendar.events.create"). When set, returns the full descriptor for just that capability.',
    },
    limit: {
      type: 'number',
      description: `Maximum number of ranked results to return (default ${String(DEFAULT_DISCOVERY_LIMIT)}).`,
    },
  },
  additionalProperties: false,
}

/**
 * Options for {@link createDiscoveryTool}.
 * @public
 */
export interface DiscoveryToolOptions {
  /** Capability registry to search/inspect. */
  readonly registry: CapabilityRegistry
  /**
   * Active governance filter applied to results (defaults to the no-op
   * pass-through). The governance workstream supplies a real policy here.
   */
  readonly governance?: GovernanceFilter
}

interface DiscoveryArgs {
  intent?: unknown
  capability?: unknown
  limit?: unknown
}

/**
 * Create the built-in capability-discovery MCP tool over a registry, as a host
 * tool to serve beside the operation tools.
 *
 * Behavior:
 * - With `capability`: returns the full descriptor for that exact capability,
 *   or a not-found result.
 * - With `intent`: returns ranked, governance-filtered matches, each with the
 *   snippet to call it; when nothing matches, returns a "generate a new
 *   capability" next-move hint (never a UI/pixel fallback).
 *
 * @param options - Registry + optional governance filter
 * @returns The discovery tool
 * @public
 */
export function createDiscoveryTool(options: DiscoveryToolOptions): McpHostTool {
  const { registry } = options
  const governance = options.governance ?? ALLOW_ALL_GOVERNANCE

  return {
    name: DISCOVERY_TOOL_NAME,
    description:
      'Discover typed macts capabilities for an intent (or inspect one by name). Returns ranked matches with risk, required permission, and the snippet to call each. Prefer this over loading every app tool.',
    inputSchema: DISCOVERY_INPUT_SCHEMA,
    handler: (args: unknown): Promise<unknown> => {
      const { intent, capability, limit } = (args ?? {}) as DiscoveryArgs

      // Inspect mode: exact capability name. Apply the active governance filter
      // so a denied capability is never leaked through inspection while it is
      // hidden from search results.
      if (typeof capability === 'string' && capability.length > 0) {
        const outcome = inspectCapability(registry, capability, governance)
        if (outcome.kind === 'not-found') {
          return Promise.resolve({
            found: false,
            capability,
            message: `Unknown capability "${capability}". Search by intent to discover available capabilities.`,
          })
        }
        if (outcome.kind === 'denied') {
          // Withhold the descriptor; report a structured not-available result.
          return Promise.resolve({
            found: false,
            available: false,
            capability,
            governance: 'denied',
            ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
            message: `Capability "${capability}" is denied by the active governance policy.`,
          })
        }
        const found = outcome.capability
        return Promise.resolve({
          found: true,
          governance: outcome.decision.disposition,
          capability: {
            name: found.name,
            app: found.app,
            appBundleId: found.appBundleId,
            resource: found.resource,
            operation: found.operation,
            description: found.description,
            risk: found.risk,
            permission: found.permission ?? null,
            inputSchema: found.inputSchema,
            // null when the CLI has no command for this operation.
            call: found.cliSnippet ?? null,
          },
        })
      }

      // Search mode: free-text intent.
      if (typeof intent !== 'string' || intent.trim().length === 0) {
        return Promise.resolve({
          error: 'Provide either an "intent" to search or a "capability" name to inspect.',
        })
      }

      const max = resolveDiscoveryLimit(limit, DEFAULT_DISCOVERY_LIMIT)
      // governedDiscoverySearch applies governance BEFORE slicing so that
      // denied capabilities are backfilled with lower-ranked allowed ones,
      // and the caller receives up to `max` usable (non-denied) results.
      const outcome = governedDiscoverySearch(registry, intent, max, governance)

      // Genuine no-match: suggest generating a new capability.
      if (outcome.kind === 'no-match') {
        return Promise.resolve({
          intent,
          results: [],
          nextMove: 'generate-capability',
          message:
            'No matching capability. Generate a new one from a manifest with `macts generate <manifest> --out-dir packages` instead of driving the UI.',
        })
      }

      // Matches existed but governance denied them all — distinct from no-match.
      // Do NOT suggest generating a new capability here.
      if (outcome.kind === 'governance-blocked') {
        return Promise.resolve({
          intent,
          results: [],
          governance: 'denied',
          deniedCount: outcome.deniedCount,
          message: `${String(outcome.deniedCount)} matching ${outcome.deniedCount === 1 ? 'capability is' : 'capabilities are'} denied by the active governance policy. Request approval rather than generating a new capability.`,
        })
      }

      return Promise.resolve({
        intent,
        results: outcome.governed.map(({ capability: cap, decision }) => ({
          name: cap.name,
          app: cap.app,
          risk: cap.risk,
          permission: cap.permission ?? null,
          description: cap.description,
          call: cap.cliSnippet ?? null,
          governance: decision.disposition,
        })),
      })
    },
  }
}
