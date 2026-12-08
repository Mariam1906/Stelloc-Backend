export type OperationalDependency = "database" | "stellar_rpc";

export interface OperationalAlert {
  service: "stelloc-backend";
  severity: "critical";
  dependency: OperationalDependency;
  operation: string;
  occurredAt: string;
  message: string;
}

export type AlertSink = (alert: OperationalAlert) => Promise<void>;

interface OperationalMonitorOptions {
  alertSink?: AlertSink;
  alertCooldownMs?: number;
  now?: () => Date;
}

function metricLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  return `{${entries
    .map(
      ([key, value]) =>
        `${key}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    )
    .join(",")}}`;
}

export class OperationalMonitor {
  private readonly counters = new Map<string, number>();
  private readonly lastAlertAt = new Map<string, number>();
  private readonly alertCooldownMs: number;
  private readonly now: () => Date;
  private readonly alertSink?: AlertSink;

  public constructor(options: OperationalMonitorOptions = {}) {
    this.alertSink = options.alertSink;
    this.alertCooldownMs = options.alertCooldownMs ?? 300_000;
    this.now = options.now ?? (() => new Date());
  }

  public recordAbuse(category: string, outcome: string) {
    // Only bounded, server-defined labels; never put tokens, IP addresses or codes in metrics.
    this.increment("abuse|" + category + "|" + outcome);
  }

  public recordHttpResponse(method: string, route: string, statusCode: number) {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    this.increment(`http|${method.toUpperCase()}|${route}|${statusClass}`);
  }

  public async recordDependencyFailure(
    dependency: OperationalDependency,
    operation: string,
    error: unknown,
  ): Promise<void> {
    this.increment(`dependency|${dependency}|${operation}`);
    if (!this.alertSink) return;

    const key = `${dependency}|${operation}`;
    const now = this.now();
    const previous = this.lastAlertAt.get(key);
    if (
      previous !== undefined &&
      now.getTime() - previous < this.alertCooldownMs
    )
      return;

    this.lastAlertAt.set(key, now.getTime());
    const message =
      error instanceof Error
        ? error.message.slice(0, 240)
        : "Dependency failure";
    try {
      await this.alertSink({
        service: "stelloc-backend",
        severity: "critical",
        dependency,
        operation,
        occurredAt: now.toISOString(),
        message,
      });
      this.increment(`alert|${dependency}|delivered`);
    } catch {
      this.increment(`alert|${dependency}|failed`);
    }
  }

  public renderPrometheus(): string {
    const lines = [
      "# HELP stelloc_http_responses_total HTTP responses grouped by method, route and status class.",
      "# TYPE stelloc_http_responses_total counter",
    ];
    for (const [key, value] of [...this.counters.entries()].sort()) {
      const [kind, first, second, third] = key.split("|");
      if (kind !== "http") continue;
      lines.push(
        `stelloc_http_responses_total${metricLabels({ method: first!, route: second!, status_class: third! })} ${value}`,
      );
    }
    lines.push(
      "# HELP stelloc_dependency_failures_total Database and Stellar RPC operation failures.",
      "# TYPE stelloc_dependency_failures_total counter",
    );
    for (const [key, value] of [...this.counters.entries()].sort()) {
      const [kind, dependency, operation] = key.split("|");
      if (kind !== "dependency") continue;
      lines.push(
        `stelloc_dependency_failures_total${metricLabels({ dependency: dependency!, operation: operation! })} ${value}`,
      );
    }
    lines.push(
      "# HELP stelloc_alert_delivery_total Operational alert delivery outcomes.",
      "# TYPE stelloc_alert_delivery_total counter",
    );
    for (const [key, value] of [...this.counters.entries()].sort()) {
      const [kind, dependency, outcome] = key.split("|");
      if (kind !== "alert") continue;
      lines.push(
        `stelloc_alert_delivery_total${metricLabels({ dependency: dependency!, outcome: outcome! })} ${value}`,
      );
    }
    lines.push("# HELP stelloc_abuse_events_total Blocked API abuse events.");
    lines.push("# TYPE stelloc_abuse_events_total counter");
    for (const [key, value] of [...this.counters.entries()].sort()) {
      const [kind, category, outcome] = key.split("|");
      if (kind !== "abuse") continue;
      lines.push(
        `stelloc_abuse_events_total${metricLabels({ category: category!, outcome: outcome! })} ${value}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }

  private increment(key: string) {
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }
}

export function createWebhookAlertSink(webhookUrl: string): AlertSink {
  return async (alert) => {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(alert),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok)
      throw new Error(`Alert webhook returned HTTP ${response.status}`);
  };
}
