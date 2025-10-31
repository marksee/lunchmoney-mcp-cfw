export interface LunchMoneyClientOptions {
  token: string;
  baseUrl?: string;
}

export class LunchMoneyClient {
  private readonly token: string;
  private readonly baseUrl: string;

  constructor(options: LunchMoneyClientOptions) {
    if (!options.token) {
      throw new Error("Lunch Money token is required");
    }

    this.token = options.token;
    this.baseUrl = options.baseUrl ?? "https://dev.lunchmoney.app/v1";
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    headers.set("Authorization", `Bearer ${this.token}`);
    headers.set("Accept", "application/json");
    if (!headers.has("User-Agent")) {
      headers.set("User-Agent", "lunchmoney-mcp-cfw/0.1.0");
    }
    if (!headers.has("Content-Type") && init.method && init.method !== "GET") {
      headers.set("Content-Type", "application/json");
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers
    });

    if (!response.ok) {
      const errorBody = await this.safeReadBody(response);
      throw new Error(`Lunch Money API request failed (${response.status}): ${errorBody}`);
    }

    if (response.status === 204) {
      return undefined as unknown as T;
    }

    return (await response.json()) as T;
  }

  private async safeReadBody(response: Response): Promise<string> {
    try {
      const text = await response.text();
      return text || "<empty response>";
    } catch (error) {
      console.error("Failed to read error body", error);
      return "<unavailable>";
    }
  }

  async listAccounts(): Promise<unknown> {
    return this.request("/assets");
  }

  async listCategories(): Promise<unknown> {
    return this.request("/categories");
  }

  async listBudgets(): Promise<unknown> {
    return this.request("/budgets");
  }

  async listTags(): Promise<unknown> {
    return this.request("/tags");
  }

  async listRecurringExpenses(): Promise<unknown> {
    return this.request("/recurring_expenses");
  }

  async listTransactions(params: ListTransactionsParams = {}): Promise<unknown> {
    const query = new URLSearchParams();
    if (params.limit !== undefined) {
      query.set("limit", String(params.limit));
    }
    if (params.offset !== undefined) {
      query.set("offset", String(params.offset));
    }
    if (params.startDate) {
      query.set("start_date", params.startDate);
    }
    if (params.endDate) {
      query.set("end_date", params.endDate);
    }
    if (params.tagId) {
      query.set("tag_id", String(params.tagId));
    }
    if (params.categoryId) {
      query.set("category_id", String(params.categoryId));
    }
    if (params.recurringId) {
      query.set("recurring_id", String(params.recurringId));
    }
    if (params.status) {
      query.set("status", params.status);
    }

    const queryString = query.toString();
    const path = queryString ? `/transactions?${queryString}` : "/transactions";
    return this.request(path, { method: "GET" });
  }

  async getTransaction(id: number): Promise<unknown> {
    return this.request(`/transactions/${id}`);
  }
}

export interface ListTransactionsParams {
  limit?: number;
  offset?: number;
  startDate?: string;
  endDate?: string;
  tagId?: number;
  categoryId?: number;
  recurringId?: number;
  status?: "uncleared" | "cleared" | "recurring";
}
