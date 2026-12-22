/*
 * Who the GM's client believes a request is from. Run with `node tools/test-socket.mjs`.
 *
 * Players ask the active GM's client to drop items, hand them over and travel, through the
 * module's socket. A player can write anything into a message from the browser's console, so the
 * only proof of who is asking is the second argument of the listener, which Foundry's server
 * fills in from the sender's own login. The module's own listener is run here, against stand-ins
 * for Foundry: a request naming someone else in the message is judged as its real sender's, one
 * whose sender is unknown does nothing, and an owner's own request still goes through, as does
 * the GM's own travel, which never crosses the socket.
 */
const hooks = {};
const addHook = (name, fn) => (hooks[name] ??= []).push(fn);
globalThis.Hooks = { on: addHook, once: addHook, callAll() {}, call() {} };
class Application { static DEFAULT_OPTIONS = {}; }
globalThis.foundry = {
	applications: {
		api: { ApplicationV2: Application, DocumentSheetV2: Application, HandlebarsApplicationMixin: (Base) => class extends Base {} },
		instances: new Map(),
	},
	utils: { escapeHTML: (s) => String(s), getRoute: (p) => p, randomID: () => "id" },
};
globalThis.document = { getElementById: () => null };
globalThis.ui = { notifications: { info() {}, warn() {}, error() {} } };
globalThis.CONFIG = { Actor: {} };
globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2 } };
globalThis.fetch = async () => ({ ok: false, status: 404 });
globalThis.Audio = class { addEventListener() {} };
// Foundry's own addition to String
String.prototype.slugify = function () { return this.toLowerCase().replace(/[^a-z0-9]+/g, "-"); };

let did = [];
globalThis.ChatMessage = { getSpeaker: () => ({}), create: async () => { did.push("chat"); } };

const user = (id, isGM = false) => ({ id, isGM });
const gm = user("gm", true);
const alice = user("alice");
const mallory = user("mallory");
const users = new Map([gm, alice, mallory].map((u) => [u.id, u]));
users.activeGM = { ...gm, isSelf: true };

// Alice's character, with one item; both players have a character to receive things
const ownedBy = (owner) => (who) => who?.isGM || who?.id === owner;
const actor = (id, owner) => {
	const made = {
		id, name: id, uuid: `Actor.${id}`, testUserPermission: ownedBy(owner), items: new Map(),
		getFlag: (_, key) => key === "pileActor",
		createEmbeddedDocuments: async (_, [data]) => { did.push(`${id} gets ${data.name}`); },
	};
	made.items.set("gun", {
		id: "gun", name: `${id}'s gun`, system: { quantity: 1 }, toObject() { return { name: this.name }; },
		delete: async () => { did.push(`${id} loses gun`); },
	});
	return made;
};
const hero = actor("hero", "alice");
const thief = actor("thief", "mallory");
const actors = [hero, thief];
actors.get = (id) => actors.find((a) => a.id === id);

// the world map's token is Alice's. A path of one hex is where travel() stops: reaching it means it was let through
const grid = {
	isHexagonal: true, sizeX: 100, sizeY: 100, getCenterPoint: (p) => p,
	getDirectPath: () => { did.push("travels"); return [{}]; },
};
const map = { id: "map", grid };
const token = { id: "tok", uuid: "Scene.map.Token.tok", parent: map, x: 0, y: 0, actorId: "hero", actor: hero, testUserPermission: ownedBy("alice"), getFlag: () => false };
globalThis.fromUuid = async (uuid) => [hero, thief, token].find((d) => d.uuid === uuid) ?? null;

let listener = null;
const sent = [];
const settings = { travelEnabled: true, travelAnyToken: true, worldMapSceneId: "map" };
globalThis.game = {
	users, actors, user: gm, system: { id: "fallout" }, scenes: { get: () => null },
	settings: { get: (_, key) => settings[key] ?? "", register() {}, registerMenu() {} },
	modules: { get: () => ({ active: true }) },
	itempiles: { API: { createItemPile: async () => { did.push("pile"); } } },
	socket: { on: (_, fn) => { listener = fn; }, emit: (_, msg) => sent.push(msg) },
};

let failed = 0;
let count = 0;
const check = (name, ok, detail) => {
	count++;
	if (ok) return;
	failed++;
	console.log(`FAIL ${name}`, JSON.stringify(detail ?? ""));
};
const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
/** What the GM's client does about a message, as the server delivers it from `senderId`. */
const receive = async (msg, senderId) => {
	did = [];
	await listener(msg, senderId);
	return did;
};

await import("../scripts/module.mjs");
for (const fn of hooks.ready) await fn();
check("the module listens on its socket", typeof listener === "function");

const requests = {
	drop: { action: "dropItem", actorUuid: "Actor.hero", itemId: "gun", sceneId: "map", x: 0, y: 0 },
	transfer: { action: "transferItem", sourceActorId: "hero", targetActorId: "thief", itemId: "gun" },
	travel: { action: "travel", tokenUuid: token.uuid, destination: { x: 500, y: 0 } },
};
const works = { drop: ["pile", "hero loses gun"], transfer: ["thief gets hero's gun", "hero loses gun"], travel: ["travels"] };

for (const [name, msg] of Object.entries(requests)) {
	const all = (list) => works[name].every((w) => list.includes(w));
	let r = await receive(msg, "alice");
	check(`${name}: the owner's own request works`, all(r), r);
	r = await receive({ ...msg, userId: "mallory" }, "alice");
	check(`${name}: whatever user the message names is ignored`, all(r), r);
	r = await receive(msg, "gm");
	check(`${name}: another GM's request works`, all(r), r);
	r = await receive(msg, "mallory");
	check(`${name}: not for someone who does not own it`, !r.length, r);
	for (const faked of ["alice", "gm", "nobody", undefined]) {
		r = await receive({ ...msg, userId: faked, senderId: faked }, "mallory");
		check(`${name}: not by naming ${faked} in the message`, !r.length, r);
	}
	for (const sender of [undefined, "nobody"]) {
		r = await receive({ ...msg, userId: "alice" }, sender);
		check(`${name}: not when the sender is ${sender}`, !r.length, r);
	}
	users.activeGM.isSelf = false;
	r = await receive(msg, "alice");
	check(`${name}: only the active GM's client acts`, !r.length, r);
	users.activeGM.isSelf = true;
}

/* ---- dragging the token on the world map ---- */
const { PipBoyTravel } = await import("../scripts/travel.mjs");
const move = { waypoints: [{ x: 500, y: 0 }] };
did = [];
check("the GM's own drag is taken over", PipBoyTravel.onPreMoveToken(token, move, {}) === false);
await settle();
check("and travels at once, without the socket", did.includes("travels") && !sent.length, { did, sent });
game.user = alice;
did = [];
PipBoyTravel.onPreMoveToken(token, move, {});
await settle();
check("a player's drag asks the GM", sent.length === 1 && sent[0].action === "travel" && !did.length, { did, sent });
game.user = gm;
const r = await receive(sent[0], "alice");
check("and that request travels", r.includes("travels"), r);
did = [];
await PipBoyTravel.travel(requests.travel);
check("travel without a user goes nowhere", !did.length, did);

console.log(failed ? `FAIL: ${failed} of ${count}` : `PASS: ${count} checks`);
process.exit(failed ? 1 : 0);
