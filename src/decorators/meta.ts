import { invalidCapabilityMember } from '../modern/request-meta.ts'
import { collectHeaderParams } from '../modern/headers.ts'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import type {
  MCPTool,
  MCPResource,
  MCPPrompt,
  MCPPluginOptions,
  McpCallToolContext,
  ResourceHandlers,
  ResourceSubscribeHandler,
  ResourceUnsubscribeHandler
} from '../types.ts'
import { callRegisteredTool, getOutputValidator } from '../handlers.ts'
import { schemaToArguments, validateToolSchema, isTypeBoxSchema } from '../validation/index.ts'
import type { JsonSchemaValidator } from '../validation/json-schema-validator.ts'
import type { ServerCapabilities } from '../schema.ts'
import { JSONRPC_VERSION } from '../schema.ts'

interface MCPDecoratorsOptions {
  tools: Map<string, MCPTool>
  resources: Map<string, MCPResource>
  prompts: Map<string, MCPPrompt>
  resourceHandlers: ResourceHandlers
  opts: MCPPluginOptions
  jsonSchemaValidator?: JsonSchemaValidator
  capabilities: ServerCapabilities
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/

const SUPPORTED_OUTPUT_DIALECTS = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2020-12/schema#'
])

const mcpDecoratorsPlugin: FastifyPluginAsync<MCPDecoratorsOptions> = async (app, options) => {
  const { tools, resources, prompts, resourceHandlers, opts, jsonSchemaValidator, capabilities } = options

  // Registrations before the server is ready are its initial lists; only later
  // ones change a list a client may already hold.
  let ready = false
  app.addHook('onReady', async () => { ready = true })

  /** Tell clients a list changed, when the server declares it does so. */
  function announceListChange (list: 'tools' | 'resources' | 'prompts'): void {
    if (!ready || !(capabilities[list] as { listChanged?: boolean } | undefined)?.listChanged) return
    app.mcpBroadcastNotification({
      jsonrpc: JSONRPC_VERSION,
      method: `notifications/${list}/list_changed`
    }).catch((error: unknown) => app.log.warn({ err: error, list }, 'Could not announce list change'))
  }

  // Enhanced tool decorator with TypeBox schema support
  app.decorate('mcpAddTool', (
    definition: any,
    handler?: any
  ) => {
    const name = definition.name
    if (!name) {
      throw new Error('Tool definition must have a name')
    }
    // The spec recommends 1-128 characters from [A-Za-z0-9_.-]; other names
    // may not work with every client, so flag them without refusing.
    if (!TOOL_NAME.test(name)) {
      app.log.warn({ tool: name }, 'Tool name should be 1-128 characters of A-Z, a-z, 0-9, _, - and .')
    }

    // Validate schema if provided
    if (definition.inputSchema) {
      const schemaErrors = validateToolSchema(definition.inputSchema)
      if (schemaErrors.length > 0) {
        throw new Error(`Invalid tool schema for '${name}': ${schemaErrors.join(', ')}`)
      }

      // An `x-mcp-header` annotation the transport cannot mirror makes the
      // definition invalid, and 2026-07-28 clients would never see the tool:
      // say so now rather than hide it.
      const headers = collectHeaderParams(definition.inputSchema)
      if (!headers.ok) {
        throw new Error(`Invalid tool schema for '${name}': ${headers.message}`)
      }

      // When AJV validation is on, an uncompilable plain JSON Schema must fail
      // registration rather than register a tool whose inputs can't be checked
      if (jsonSchemaValidator && !isTypeBoxSchema(definition.inputSchema)) {
        try {
          jsonSchemaValidator.compileAndCache(definition.inputSchema)
        } catch (error) {
          throw new Error(`Invalid tool schema for '${name}': ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    // Structured results are validated with JSON Schema 2020-12, the dialect
    // MCP specifies. A schema declaring another dialect could never validate,
    // so say so now rather than fail every call with a misleading mismatch.
    const outputDialect = (definition.outputSchema as { $schema?: unknown } | undefined)?.$schema
    if (outputDialect !== undefined && !SUPPORTED_OUTPUT_DIALECTS.has(String(outputDialect))) {
      throw new Error(`Invalid output schema for '${name}': dialect '${outputDialect}' is not supported; use JSON Schema 2020-12`)
    }
    // Compile now: a schema that cannot be compiled (an unknown type, an
    // unresolvable `$ref`) would otherwise fail every call, blaming the result.
    if (definition.outputSchema !== undefined && !isTypeBoxSchema(definition.outputSchema)) {
      try {
        getOutputValidator().compileAndCache(definition.outputSchema)
      } catch (error) {
        throw new Error(`Invalid output schema for '${name}': ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const inputCapabilities = definition.inputCapabilities
    if (inputCapabilities !== undefined) {
      if (typeof inputCapabilities !== 'object' || inputCapabilities === null || Array.isArray(inputCapabilities)) {
        throw new Error(`Invalid inputCapabilities for '${name}': expected client capabilities`)
      }
      // Held to the same shape as a client's declaration, which it is
      // compared against on every call.
      const member = invalidCapabilityMember(inputCapabilities as Record<string, unknown>)
      if (member !== undefined) {
        throw new Error(`Invalid inputCapabilities for '${name}': '${member}' must be an object`)
      }
    }

    // TypeBox schemas are already JSON Schema compatible
    const toolDefinition = definition

    tools.set(name, {
      definition: {
        ...toolDefinition,
        // Store the original schema for validation (TypeBox or JSON Schema)
        inputSchema: definition.inputSchema || toolDefinition.inputSchema
      },
      handler
    })
    announceListChange('tools')
  })

  app.decorate('mcpCallTool', (name: string, args: Record<string, unknown>, context: McpCallToolContext) => {
    return callRegisteredTool(name, args, {
      app,
      opts,
      tools,
      jsonSchemaValidator,
      request: context.request,
      reply: context.reply,
      authContext: context.authContext
    })
  })

  app.decorate('mcpHasTool', (name: string): boolean => {
    return tools.has(name)
  })

  app.decorate('mcpListToolNames', (): readonly string[] => {
    return [...tools.keys()]
  })

  // Enhanced resource decorator with URI schema support
  app.decorate('mcpAddResource', (
    definition: any,
    handler?: any
  ) => {
    const uriPattern = definition.uriPattern || definition.uri
    if (!uriPattern) {
      throw new Error('Resource definition must have a uri or uriPattern')
    }

    // Multiple captures in one segment can cause exponential regex backtracking.
    // Slash-separated captures cannot overlap because each matches only [^/]+.
    for (const segment of uriPattern.split('/')) {
      const placeholders = segment.match(/\{[^}]*\}/g)
      if (placeholders && placeholders.length > 1) {
        throw new Error('Resource URI templates must contain at most one placeholder per slash-delimited segment')
      }
    }

    // Convert uriPattern to uri for the definition
    const resourceDefinition = {
      ...definition,
      uri: uriPattern
    }

    resources.set(uriPattern, { definition: resourceDefinition, handler })
    announceListChange('resources')
  })

  // Enhanced prompt decorator with argument schema support
  app.decorate('mcpAddPrompt', (
    definition: any,
    handler?: any
  ) => {
    const name = definition.name
    if (!name) {
      throw new Error('Prompt definition must have a name')
    }

    // Generate arguments array from schema if provided
    const promptDefinition = definition.argumentSchema
      ? {
          ...definition,
          arguments: schemaToArguments(definition.argumentSchema)
        }
      : definition

    prompts.set(name, {
      definition: {
        ...promptDefinition,
        // Store the original TypeBox schema for validation
        argumentSchema: definition.argumentSchema
      },
      handler
    })
    announceListChange('prompts')
  })

  // Resource subscription handler setters
  app.decorate('mcpSetResourceSubscribeHandler', (handler: ResourceSubscribeHandler) => {
    resourceHandlers.subscribeHandler = handler
    // Default capabilities only: an explicit configuration is used as given.
    if (opts.capabilities === undefined && capabilities.resources) {
      capabilities.resources.subscribe = true
    }
  })

  app.decorate('mcpSetResourceUnsubscribeHandler', (handler: ResourceUnsubscribeHandler) => {
    resourceHandlers.unsubscribeHandler = handler
  })
}

export default fp(mcpDecoratorsPlugin, {
  name: 'mcp-decorators'
})
