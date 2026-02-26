import triggers from '../triggers.json';

// Random animal emojis for attention-grabbing messages
const ANIMAL_EMOJIS = [
	'🦎', '🐸', '🦊', '🐼', '🐨', '🦁', '🐯', '🐻', '🐙', '🦑',
	'🦈', '🐬', '🐳', '🦩', '🦜', '🦚', '🦋', '🐝', '🐞', '🦂',
	'🐢', '🐍', '🦕', '🦖', '🐊', '🦧', '🦥', '🦦', '🦔', '🐿️'
];

function getRandomAnimalEmoji() {
	return ANIMAL_EMOJIS[Math.floor(Math.random() * ANIMAL_EMOJIS.length)];
}

export default {
	async fetch(request, env, ctx) {
		console.log("=== NEW REQUEST ===");
		console.log(`[Request] Method: ${request.method}`);
		
		if (request.method !== "POST") {
			console.warn("[Request] Rejected: Method not allowed");
			return new Response("Method not allowed", { status: 405 });
		}

		const body = await request.text();
		const timestamp = request.headers.get("X-Slack-Request-Timestamp");
		const signature = request.headers.get("X-Slack-Signature");

		// 1. Verify Slack Signature
		const valid = await verifySignature(timestamp, body, signature, env.SLACK_SIGNING_SECRET);
		if (!valid) {
			return new Response("Invalid signature", { status: 403 });
		}

		const json = JSON.parse(body);
		console.log(`[Event] Type: ${json.type}`);

		// 2. Handle URL Verification (Challenge)
		if (json.type === "url_verification") {
			console.log("[Event] URL Verification challenge received");
			console.log(`[Event] Challenge: ${json.challenge}`);
			return new Response(JSON.stringify({ challenge: json.challenge }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// 3. Handle Events
		if (json.type === "event_callback") {
			const event = json.event;
			console.log(`[Event] Event type: ${event.type}`);

			// Handle message events, but ignore bot messages to avoid loops
			if (event.type === "message" && !event.bot_id && event.text) {
				const text = event.text;
				const channel = event.channel;
				const userId = event.user;
				const isThreadMessage = !!event.thread_ts;
				const threadTs = event.thread_ts || event.ts; // Use existing thread or create new one
				
				console.log(`[Message] Channel: ${channel}`);
				console.log(`[Message] User: ${userId}`);
				console.log(`[Message] Is thread: ${isThreadMessage}`);
				console.log(`[Message] Thread TS: ${threadTs}`);
				console.log(`[Message] Text: "${text}"`);

				let triggerFound = false;
				for (const trigger of triggers) {
					// Check if user is excluded from this trigger
					if (trigger.excludeUsers && trigger.excludeUsers.length > 0) {
						if (trigger.excludeUsers.includes(userId)) {
							console.log(`[Trigger] Skipping "${trigger.pattern}" - user ${userId} is excluded`);
							continue;
						}
					}
					
					// Check if trigger should only work on channel messages (not threads)
					if (trigger.triggerOnThreads === false && isThreadMessage) {
						console.log(`[Trigger] Skipping "${trigger.pattern}" - thread messages disabled for this trigger`);
						continue;
					}
					
					// Check channel scope if defined
					if (trigger.channels && trigger.channels.length > 0) {
						if (!trigger.channels.includes(channel)) {
							console.log(`[Trigger] Skipping "${trigger.pattern}" - channel not in scope`);
							continue;
						}
					}

					let matched = false;
					if (trigger.regex) {
						const re = new RegExp(trigger.pattern, "i");
						matched = re.test(text);
					} else {
						matched = text.toLowerCase().includes(trigger.pattern.toLowerCase());
					}

					if (matched) {
						console.log(`[Match] ✅ Trigger "${trigger.pattern}" matched!`);
						console.log(`[Match] Responding to channel: ${channel}`);
						console.log(`[Match] Thread TS: ${threadTs}`);
						console.log(`[Match] Response: "${trigger.response}"`);
						ctx.waitUntil(handleTrigger(trigger, channel, threadTs, event, env));
						triggerFound = true;
						break;
					}
				}
				
				if (!triggerFound) {
					console.log("[Match] No triggers matched this message");
				}
			} else if (event.bot_id) {
				console.log("[Message] Ignoring bot message to avoid loops");
			}
		}

		console.log("[Response] Returning OK");
		return new Response("OK", { status: 200 });
	},
};

async function handleTrigger(trigger, channel, threadTs, event, env) {
	// Determine where to send the message to.
	const responseChannel = trigger.targetChannel || channel;
	const useThread = !trigger.targetChannel; // Only use thread if responding in same channel
	
	console.log(`[API] Posting message to channel ${responseChannel}...`);
	console.log(`[API] Thread TS: ${useThread ? threadTs : 'N/A (cross-channel)'}`);
	console.log(`[API] Message text: "${trigger.response}"`);
	
	// Build the message text
	let messageText = trigger.response;
	
	// Replace {animal} placeholder with a random animal emoji if enabled
	if (trigger.randomAnimalEmoji) {
		messageText = messageText.replace(/\{animal\}/g, getRandomAnimalEmoji);
		console.log(`[API] Random animal emoji applied to message`);
	}
	
	// If sending to a different channel and includeLink is true, add a link to the original message
	if (trigger.targetChannel && trigger.includeLink) {
		// Slack message permalink format: https://slack.com/archives/{channel}/p{ts without dot}
		const originalTs = event.ts.replace('.', '');
		const messageLink = `https://slack.com/archives/${channel}/p${originalTs}`;
		messageText = `${trigger.response}\n\n<${messageLink}|View original message>`;
		console.log(`[API] Including link to original message: ${messageLink}`);
	}
	
	const postBody = {
		channel: responseChannel,
		text: messageText,
	};
	
	// Only add thread_ts if responding in same channel
	if (useThread) {
		postBody.thread_ts = threadTs;
	}
	
	const response = await fetch("https://slack.com/api/chat.postMessage", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
		},
		body: JSON.stringify(postBody),
	});

	const result = await response.json();
	console.log(`[API] Response status: ${response.status}`);
	console.log(`[API] Response ok: ${result.ok}`);
	
	if (!result.ok) {
		console.error(`[API] ❌ postMessage Error: ${result.error}`);
		return;
	}
	
	console.log(`[API] ✅ Message posted successfully (ts: ${result.ts})`);

	if (trigger.type === "temporary") {
		const ts = result.ts;
		const delay = trigger.delay || 5000;
		console.log(`[Temporary] Will delete message in ${delay}ms`);

		await new Promise((resolve) => setTimeout(resolve, delay));

		console.log(`[API] Deleting temporary message...`);
		const deleteResponse = await fetch("https://slack.com/api/chat.delete", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
			},
			body: JSON.stringify({
				channel: responseChannel,
				ts: ts,
			}),
		});
		
		const deleteResult = await deleteResponse.json();
		if (deleteResult.ok) {
			console.log(`[API] ✅ Temporary message deleted`);
		} else {
			console.error(`[API] ❌ Delete failed: ${deleteResult.error}`);
		}
	}
}

async function verifySignature(timestamp, body, signature, secret) {
	if (!timestamp || !signature || !secret) {
		return false;
	}

	// 1. Replay attack protection
	const now = Math.floor(Date.now() / 1000);
	const fiveMinutesAgo = now - 60 * 5;
	const requestTimestamp = parseInt(timestamp);
	
	if (requestTimestamp < fiveMinutesAgo) {
		console.error(`[Auth] ❌ Request older than 5 minutes (${now - requestTimestamp}s old)`);
		return false;
	}

	// 2. Prepare the base string
	const sigBaseString = `v0:${timestamp}:${body}`;

	// 3. Import the key
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);

	// 4. Sign the base string
	const signatureBuffer = await crypto.subtle.sign(
		"HMAC",
		key,
		enc.encode(sigBaseString)
	);

	// 5. Convert to hex
	const computedSignature = Array.from(new Uint8Array(signatureBuffer))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");

	const signatureParts = signature.split("=");
	const actualSignature = signatureParts.length === 2 ? signatureParts[1] : signature;

	if (actualSignature !== computedSignature) {
		console.error("[Auth] ❌ Signature mismatch");
	}

	return actualSignature === computedSignature;
}
