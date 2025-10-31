import { z } from "zod";
import { LunchMoneyClient, ListTransactionsParams } from "./client";

export interface ToolDefinition<TParsed extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  description: string;
  inputSchema: object;
  outputSchema: object;
  parse: (rawArgs: unknown) => TParsed;
  execute: (args: TParsed) => Promise<unknown>;
}

export interface Manifest {
  name: string;
  version: string;
  description: string;
  instructions?: string;
  tools: ToolDefinition[];
}

const emptyObjectSchema = z.object({}).strict();
const getTransactionSchema = z.object({
  id: z.number().int().positive()
});
const listTransactionsSchema = z
  .object({
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    tagId: z.number().int().optional(),
    categoryId: z.number().int().optional(),
    recurringId: z.number().int().optional(),
    status: z.enum(["uncleared", "cleared", "recurring"]).optional()
  })
  .strict();

function emptyObjectJsonSchema(): object {
  return {
    type: "object",
    properties: {},
    additionalProperties: false
  };
}

function listTransactionsJsonSchema(): object {
  return {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 500 },
      offset: { type: "integer", minimum: 0 },
      startDate: { type: "string", format: "date" },
      endDate: { type: "string", format: "date" },
      tagId: { type: "integer" },
      categoryId: { type: "integer" },
      recurringId: { type: "integer" },
      status: { type: "string", enum: ["uncleared", "cleared", "recurring"] }
    },
    additionalProperties: false
  };
}

function getTransactionJsonSchema(): object {
  return {
    type: "object",
    properties: {
      id: { type: "integer", minimum: 1 }
    },
    required: ["id"],
    additionalProperties: false
  };
}

export function createManifest(client: LunchMoneyClient): Manifest {
  const tools: ToolDefinition[] = [
    {
      name: "list_accounts",
      description:
        "Retrieve the authenticated user's asset accounts (cash, investment, crypto, etc.) from Lunch Money.",
      inputSchema: emptyObjectJsonSchema(),
      outputSchema: {
        type: "object",
        properties: {
          assets: {
            type: "array",
            description: "List of asset accounts returned by Lunch Money",
            items: { type: "object" }
          }
        },
        required: ["assets"],
        additionalProperties: true
      },
      parse: (rawArgs) => emptyObjectSchema.parse(rawArgs ?? {}),
      execute: async () => client.listAccounts()
    },
    {
      name: "list_categories",
      description: "Retrieve all categories configured in Lunch Money.",
      inputSchema: emptyObjectJsonSchema(),
      outputSchema: {
        type: "object",
        additionalProperties: true
      },
      parse: (rawArgs) => emptyObjectSchema.parse(rawArgs ?? {}),
      execute: async () => client.listCategories()
    },
    {
      name: "list_budgets",
      description: "Retrieve budget configuration for the current month or user-defined period.",
      inputSchema: emptyObjectJsonSchema(),
      outputSchema: {
        type: "object",
        additionalProperties: true
      },
      parse: (rawArgs) => emptyObjectSchema.parse(rawArgs ?? {}),
      execute: async () => client.listBudgets()
    },
    {
      name: "list_tags",
      description: "Retrieve available tags.",
      inputSchema: emptyObjectJsonSchema(),
      outputSchema: {
        type: "object",
        additionalProperties: true
      },
      parse: (rawArgs) => emptyObjectSchema.parse(rawArgs ?? {}),
      execute: async () => client.listTags()
    },
    {
      name: "list_recurring_expenses",
      description: "Retrieve recurring expenses configured by the user.",
      inputSchema: emptyObjectJsonSchema(),
      outputSchema: {
        type: "object",
        additionalProperties: true
      },
      parse: (rawArgs) => emptyObjectSchema.parse(rawArgs ?? {}),
      execute: async () => client.listRecurringExpenses()
    },
    {
      name: "list_transactions",
      description: "Retrieve transactions filtered by optional parameters.",
      inputSchema: listTransactionsJsonSchema(),
      outputSchema: {
        type: "object",
        additionalProperties: true
      },
      parse: (rawArgs) => listTransactionsSchema.parse(rawArgs ?? {}),
      execute: async (args) => {
        const params = normalizeListTransactionsArgs(args);
        return client.listTransactions(params);
      }
    },
    {
      name: "get_transaction",
      description: "Retrieve a single transaction by identifier.",
      inputSchema: getTransactionJsonSchema(),
      outputSchema: {
        type: "object",
        additionalProperties: true
      },
      parse: (rawArgs) => getTransactionSchema.parse(rawArgs ?? {}),
      execute: async (args) => {
        const id = Number(args.id);
        return client.getTransaction(id);
      }
    }
  ];

  return {
    name: "lunchmoney-mcp",
    version: "0.1.0",
    description: "Read-only Model Context Protocol tools for the Lunch Money budgeting API.",
    instructions:
      "Use these tools to query personal finance data from Lunch Money. Only read-only endpoints are available; write operations are intentionally omitted.",
    tools
  };
}

function normalizeListTransactionsArgs(args: z.infer<typeof listTransactionsSchema>): ListTransactionsParams {
  const params: ListTransactionsParams = {};
  if (typeof args.limit === "number") {
    params.limit = args.limit;
  }
  if (typeof args.offset === "number") {
    params.offset = args.offset;
  }
  if (typeof args.startDate === "string") {
    params.startDate = args.startDate;
  }
  if (typeof args.endDate === "string") {
    params.endDate = args.endDate;
  }
  if (typeof args.tagId === "number") {
    params.tagId = args.tagId;
  }
  if (typeof args.categoryId === "number") {
    params.categoryId = args.categoryId;
  }
  if (typeof args.recurringId === "number") {
    params.recurringId = args.recurringId;
  }
  if (args.status === "uncleared" || args.status === "cleared" || args.status === "recurring") {
    params.status = args.status;
  }
  return params;
}
