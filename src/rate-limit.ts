export const RATE_LIMIT_WARN_THRESHOLD = 80;

export interface RateLimitInfo {
	status?: string;
	rateLimitType?: string;
	utilization?: number;
	resetsAt?: number;
	isUsingOverage?: boolean;
	overageInUse?: boolean;
	overageStatus?: string;
}

export interface RateLimitNotice {
	message: string;
	level: "warning";
}

// The SDK emits `allowed_warning` rate-limit events even at trivial utilization
// (e.g. 1% of the seven_day window), so those are suppressed below the threshold.
// Rejected quota events always surface, including when Extra Usage keeps the request running.
export function rateLimitNotice(
	info: RateLimitInfo | undefined,
	threshold: number = RATE_LIMIT_WARN_THRESHOLD,
): RateLimitNotice | null {
	if (info?.status === "rejected") {
		const resetsAt = info.resetsAt === undefined ? "unknown" : new Date(info.resetsAt * 1_000).toLocaleTimeString();
		if (info.rateLimitType !== "overage" && info.overageStatus !== "rejected" &&
			(info.isUsingOverage ?? info.overageInUse) === true) {
			return { message: `Claude subscription limit reached (${info.rateLimitType ?? "unknown"}) — continuing with Extra Usage; resets at ${resetsAt}`, level: "warning" };
		}
		return { message: `Claude rate limited (${info.rateLimitType ?? "unknown"}) — resets at ${resetsAt}`, level: "warning" };
	}
	if (info?.status === "allowed_warning") {
		if (info.rateLimitType === "overage" && (info.isUsingOverage ?? info.overageInUse) === false) return null;
		const percentage = (info.utilization ?? 0) * 100;
		if (percentage >= threshold) {
			return { message: `Claude rate limit warning: ${Math.round(percentage)}% used (${info.rateLimitType ?? ""})`, level: "warning" };
		}
	}
	return null;
}
