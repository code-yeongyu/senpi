import type {
	ProviderAccountFailoverEvent,
	ProviderAccountSignInEndingEvent,
} from "../../core/extensions/builtin/anthropic-subscription/account-events.ts";

// Every kind is named, so a switch never reads as a bare "it failed" (senpi#8570); session.log has the error itself.
const ACCOUNT_FAILOVER_REASONS: Record<ProviderAccountFailoverEvent["reason"], string> = {
	auth_error: "its login expired or was refused",
	login_unreadable: "this process could not read its login",
	rate_limit: "it hit a rate or usage limit",
	billing: "its account is out of credit",
	overloaded: "it was overloaded",
	org_not_allowed: "its organization is not allowed",
	entitlement: "it is not entitled to this model",
	context_overflow: "the request was too long for it",
	long_context_unavailable: "it has no long-context window",
	other: "the request failed (see session.log)",
};

export function formatAccountFailoverNotice(event: ProviderAccountFailoverEvent): string {
	const switched = event.background === true ? "A background request switched" : "Switched";
	return `${switched} ${event.provider} account ${event.from} -> ${event.to}: ${ACCOUNT_FAILOVER_REASONS[event.reason]}.`;
}

export function formatSignInEndingNotice(event: ProviderAccountSignInEndingEvent): string {
	const when = new Date(event.endsAt).toISOString().replace("T", " ").slice(0, 16);
	return `The ${event.provider} sign-in for account ${event.account} ends at ${when} UTC. Run /login ${event.provider} before then.`;
}
