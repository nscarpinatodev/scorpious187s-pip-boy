import { MODULE_ID, TINT_COLORS, FALLOUT_GREEN } from "./constants.mjs";
import { rollWeaponAttack, rollWeaponDamage, rollSkill } from "./attacks.mjs";
import { PipBoyRadio } from "./radio.mjs";
import { PipBoyLevelUp } from "./levelup.mjs";
import { LonestarCasing } from "./lonestar.mjs";

const { DocumentSheetV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** Ordered SPECIAL definition: [key, full label, single letter]. */
const SPECIAL = [
	["str", "Strength", "S"],
	["per", "Perception", "P"],
	["end", "Endurance", "E"],
	["cha", "Charisma", "C"],
	["int", "Intelligence", "I"],
	["agi", "Agility", "A"],
	["luc", "Luck", "L"],
];

const LIMBS = ["head", "torso", "armL", "armR", "legL", "legR"];

const TABS = [
	{ id: "status", label: "STATUS", icon: "fa-heart-pulse" },
	{ id: "inventory", label: "INV", icon: "fa-briefcase" },
	{ id: "data", label: "DATA", icon: "fa-microchip" },
	{ id: "map", label: "MAP", icon: "fa-map" },
	{ id: "radio", label: "RADIO", icon: "fa-radio" },
];

/**
 * The Pip-Boy window. One instance per actor; opened from the Token HUD.
 */
export class PipBoyApp extends HandlebarsApplicationMixin(DocumentSheetV2) {
	/** @type {Map<string, PipBoyApp>} live instances keyed by actor id */
	static #instances = new Map();

	#activeTab = "status";

	/**
	 * A DocumentSheetV2, so Foundry can offer the Pip-Boy in its sheet picker:
	 * a player who owns their character can then make it their sheet from the
	 * header gear, which is as close to a per-player default as core allows
	 * (the choice lives on the actor, and characters are one per player).
	 *
	 * Core builds sheets as `new cls({document})`, so the actor arrives in the
	 * options rather than positionally. `open()` still passes it positionally
	 * for the Token HUD, so both shapes are accepted.
	 */
	constructor(actorOrOptions, options = {}) {
		const isActor = actorOrOptions instanceof Actor;
		super(isActor ? { ...options, document: actorOrOptions } : (actorOrOptions ?? {}));
		// Track every instance however it was built, so a sheet opened by core
		// still gets the live refreshes `refreshFor` drives.
		PipBoyApp.#instances.set(this.document.id, this);
	}

	/** The character this Pip-Boy belongs to. An alias, so the rest of the
	 *  class reads exactly as it did before this became a sheet. */
	get actor() {
		return this.document;
	}

	static DEFAULT_OPTIONS = {
		classes: ["fallout-pipboy"],
		window: {
			icon: "fas fa-mobile-screen-button",
			resizable: true,
		},
		position: {
			width: 600,
			height: "auto",
		},
		// Nothing in the Pip-Boy is a form field bound to the document — every
		// edit goes through an explicit update — so the sheet never submits.
		form: {
			submitOnChange: false,
			closeOnSubmit: false,
		},
		actions: {
			switchTab: PipBoyApp.#onSwitchTab,
			toggleMapMode: PipBoyApp.#onToggleMapMode,
			zoomMap: PipBoyApp.#onZoomMap,
			recenterMap: PipBoyApp.#onRecenterMap,
			adjustHp: PipBoyApp.#onAdjustHp,
			adjustPaHealth: PipBoyApp.#onAdjustPaHealth,
			togglePaPower: PipBoyApp.#onTogglePaPower,
			toggleAction: PipBoyApp.#onToggleAction,
			resetActions: PipBoyApp.#onResetActions,
			toggleAim: PipBoyApp.#onToggleAim,
			toggleFavorite: PipBoyApp.#onToggleFavorite,
			addFromCompendium: PipBoyApp.#onAddFromCompendium,
			cycleInjury: PipBoyApp.#onCycleInjury,
			openItem: PipBoyApp.#onOpenItem,
			showInfo: PipBoyApp.#onShowInfo,
			rollSkill: PipBoyApp.#onRollSkill,
			adjustSkill: PipBoyApp.#onAdjustSkill,
			attackWeapon: PipBoyApp.#onAttackWeapon,
			damageWeapon: PipBoyApp.#onDamageWeapon,
			useConsumable: PipBoyApp.#onUseConsumable,
			rollItem: PipBoyApp.#onRollItem,
			toggleEquip: PipBoyApp.#onToggleEquip,
			openSettings: PipBoyApp.#onOpenSettings,
			levelUp: PipBoyApp.#onLevelUp,
			toggleLight: PipBoyApp.#onToggleLight,
			tuneStation: PipBoyApp.#onTuneStation,
			nextTrack: PipBoyApp.#onNextTrack,
			stopRadio: PipBoyApp.#onStopRadio,
		},
	};

	static PARTS = {
		main: { template: `modules/${MODULE_ID}/templates/pipboy.hbs` },
	};

	/** Core concatenates the class chain's `classes`, so every DocumentSheetV2
	 *  picks up a generic "sheet" class. Drop it: the system's sheet styling is
	 *  written for its own markup and bleeds into the CRT. */
	_initializeApplicationOptions(options) {
		const opts = super._initializeApplicationOptions(options);
		opts.classes = opts.classes.filter((c) => c !== "sheet");
		// Core opens a sheet at the default width; the Lonestar Edition is a
		// wide unit, so size it as `open()` would.
		if (PipBoyApp.layout === "lonestar") {
			opts.position.width = Math.round(PipBoyApp.baseWidth * PipBoyApp.uiScale);
		}
		return opts;
	}

	/** The casing: the Original layout's template, or the Lonestar Edition's. */
	_configureRenderParts(options) {
		const parts = super._configureRenderParts(options);
		if (PipBoyApp.layout === "lonestar") parts.main.template = LonestarCasing.TEMPLATE;
		return parts;
	}

	/** Remembered scroll position per tab, so re-renders don't jump to the top. */
	#scroll = {};

	/** Id of the item/skill whose description is shown in the lower readout. */
	#infoItemId = null;

	/** How far the readout is scrolled, and for which item, so a re-render
	 *  puts a long description back where the player was reading. */
	#infoScroll = { id: null, top: 0 };

	/** Set while the window is resized ahead of a redraw: the old readout
	 *  reflows and clamps its scroll, which isn't the player scrolling. */
	#infoScrollFrozen = false;

	/** Skill rows whose attribute/rank strip is open. Kept on the app, not in
	 *  the DOM, so editing a rank doesn't close the strip it was edited from. */
	#openSkills = new Set();

	/** The level-up wizard while it is open over the screen. */
	#levelUpWizard = null;

	/** MAP tab state: "world" | "local", and the pan/zoom view transform. */
	#mapMode = null;
	#mapView = { zoom: null, panX: 0, panY: 0 };

	/** A token has moved since the MAP was last drawn, while another tab was
	 *  showing (see refreshMaps). */
	#mapStale = false;

	get title() {
		return `Pip-Boy — ${this.actor?.name ?? ""}`;
	}

	/* -------------------------------------------- */
	/*  Lifecycle helpers                            */
	/* -------------------------------------------- */

	/** Client UI scale (1 = 100%). The layout inside the casing is all
	 *  percentage-based, so scaling the window scales the artwork and controls;
	 *  the font sizes follow via the --pip-ui-scale custom property. */
	static get uiScale() {
		return Number(game.settings.get(MODULE_ID, "uiScale")) || 1;
	}

	/** Base window width at 100%. */
	static BASE_WIDTH = 600;

	/** Which casing to draw: "original" (the PNG frames) or "lonestar". */
	static get layout() {
		return game.settings.get(MODULE_ID, "layout") === "lonestar" ? "lonestar" : "original";
	}

	/** Base window width at 100% for the chosen layout. */
	static get baseWidth() {
		return PipBoyApp.layout === "lonestar" ? LonestarCasing.BASE_WIDTH : PipBoyApp.BASE_WIDTH;
	}

	/** Re-apply the current scale to this window (settings change). */
	applyUiScale() {
		this.#infoScrollFrozen = true;
		this.setPosition({ width: Math.round(PipBoyApp.baseWidth * PipBoyApp.uiScale) });
		this.render();
	}

	/** Redraw in the chosen layout (settings change); the two differ in width. */
	applyLayout() {
		this.applyUiScale();
	}

	/** The Lonestar Edition's casing while that layout is showing. */
	#casing = null;

	/** True when this actor's configured sheet IS the Pip-Boy — checked without
	 *  constructing the sheet, so a normal actor doesn't build one just to ask. */
	static isSheetFor(actor) {
		// Mirrors ClientDocument#_getSheetClass: per-document override first,
		// then the world default for the type, then core's own fallbacks.
		const sheets = CONFIG.Actor.sheetClasses?.[actor?.type] ?? {};
		const override = actor?.getFlag("core", "sheetClass") ?? null;
		if ((override !== null) && (override in sheets)) return sheets[override].cls === PipBoyApp;
		const classes = Object.values(sheets);
		if (!classes.length) return false;
		const chosen = classes.find((s) => s.default)
			?? classes.find((s) => s.canBeDefault)
			?? classes.at(-1);
		return chosen?.cls === PipBoyApp;
	}

	/** Render a window and bring it to the front. A window that isn't drawn yet
	 *  has no element for bringToFront to move, so it waits for that render. */
	static #raise(app) {
		const wasRendered = app.rendered;
		const rendering = app.render({ force: true });
		if (wasRendered) app.bringToFront?.();
		else rendering?.then?.(() => { if (app.rendered) app.bringToFront?.(); });
		return app;
	}

	/** Open (or focus) the Pip-Boy for an actor. */
	static open(actor) {
		if (!actor) {
			ui.notifications?.warn("No character is available for the Pip-Boy.");
			return null;
		}
		// When the Pip-Boy is this actor's sheet, go through the document's own
		// sheet instance — otherwise the HUD and the sheet would each open their
		// own window for the same character.
		if (PipBoyApp.isSheetFor(actor)) return PipBoyApp.#raise(actor.sheet);
		const existing = PipBoyApp.#instances.get(actor.id);
		if (existing) return PipBoyApp.#raise(existing);
		const app = new PipBoyApp(actor, {
			id: `${MODULE_ID}-${actor.id}`,
			position: { width: Math.round(PipBoyApp.baseWidth * PipBoyApp.uiScale) },
		});
		app.render({ force: true });
		return app;
	}

	/** Bundled fallback per sound slot (null = silent unless a custom file exists). */
	static #SOUND_DEFAULTS = {
		activate: "activate.wav",
		tab: "tab.wav",
		select: "tab.wav",
		rollover: "rollover.wav",
		zoom: "rollover.wav",
		radioOn: "tab.wav",
		radioOff: "tab.wav",
		lightOn: "tab.wav",
		lightOff: "tab.wav",
		close: null,
	};

	/** Expected filenames inside the custom-sound folder, per slot. */
	static #CUSTOM_SOUND_FILES = {
		activate: "activate.wav",
		tab: "tab.wav",
		select: "select.wav",
		rollover: "rollover.wav",
		zoom: "zoom.wav",
		radioOn: "radio-on.wav",
		radioOff: "radio-off.wav",
		lightOn: "light-on.wav",
		lightOff: "light-off.wav",
		close: "close.wav",
	};

	/** Custom sound URLs discovered in the configured folder. */
	static #customSounds = new Map();

	/** Probe the configured custom-sound folder for per-slot files. Probed by
	 *  URL (HEAD request), so players don't need file-browse permission. */
	static async probeCustomSounds() {
		PipBoyApp.#customSounds.clear();
		const dir = (game.settings.get(MODULE_ID, "customSoundDir") ?? "").trim().replace(/\/+$/, "");
		if (!dir) return;
		await Promise.all(Object.entries(PipBoyApp.#CUSTOM_SOUND_FILES).map(async ([slot, name]) => {
			const url = foundry.utils.getRoute(encodeURI(`${dir}/${name}`));
			try {
				const res = await fetch(url, { method: "HEAD" });
				if (res.ok) PipBoyApp.#customSounds.set(slot, url);
			} catch (_e) { /* missing file: keep the bundled default */ }
		}));
	}

	/** Play one of the module's UI sounds locally (never broadcast). */
	static playSound(slot) {
		if (!game.settings.get(MODULE_ID, "uiSounds")) return;
		let src = PipBoyApp.#customSounds.get(slot);
		if (!src) {
			const name = PipBoyApp.#SOUND_DEFAULTS[slot];
			if (!name) return;
			src = foundry.utils.getRoute(`modules/${MODULE_ID}/sounds/${name}`);
		}
		const volume = (game.settings.get(MODULE_ID, "uiVolume") ?? 0.8)
			* (game.settings.get("core", "globalInterfaceVolume") ?? 1);
		foundry.audio.AudioHelper.play({ src, volume, autoplay: true, loop: false }, false);
	}

	/** Re-render the open Pip-Boy for an actor, if any. */
	static refreshFor(actor) {
		const app = actor ? PipBoyApp.#instances.get(actor.id) : null;
		if (app?.rendered) app.render();
	}

	/** Re-render every open Pip-Boy (e.g. when shared world-map state changes). */
	static refreshAll() {
		for (const app of PipBoyApp.#instances.values()) {
			if (app.rendered) app.render();
		}
	}

	/** A token moved, so the MAP is out of date, and nothing else is. Only a
	 *  Pip-Boy showing the MAP redraws for it: on any other tab a redraw is the
	 *  whole screen rebuilt under the player, for a change they cannot see, at
	 *  every step somebody else takes. The others redraw when they turn to it. */
	static refreshMaps() {
		for (const app of PipBoyApp.#instances.values()) {
			if (!app.rendered) continue;
			if (app.#activeTab === "map") app.render();
			else app.#mapStale = true;
		}
	}

	/** The Lonestar Edition puts itself away before the window goes: both
	 *  screens collapse and the arm drops, in place of core's own animation. */
	async _preClose(options) {
		await super._preClose(options);
		if (!this.#casing || options.animate === false || this.minimized || !this.element?.isConnected) return;
		this.#endBootSequence();
		await this.#casing.putAway();
		options.animate = false;
	}

	_onClose(options) {
		// Silent by default; sounds if a custom close.wav is configured.
		PipBoyApp.playSound("close");
		this.#endBootSequence();
		this.#casing?.destroy();
		this.#casing = null;
		this.#levelUpWizard?.close();
		this.#levelUpWizard = null;
		this.#renderHeld = false;
		this.#closeEditFlyout();
		// Another Pip-Boy may have been opened for the same actor since; only
		// clear the map when this is the instance it points at.
		if (PipBoyApp.#instances.get(this.document.id) === this) {
			PipBoyApp.#instances.delete(this.document.id);
		}
		return super._onClose(options);
	}

	/* -------------------------------------------- */
	/*  Context                                      */
	/* -------------------------------------------- */

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const actor = this.actor;
		const sys = actor.system ?? {};

		context.actor = actor;
		context.moduleId = MODULE_ID;
		context.frameColor = game.settings.get(MODULE_ID, "frameColor") ?? "green";
		context.showScanlines = game.settings.get(MODULE_ID, "scanlines") ?? true;
		context.uiScale = PipBoyApp.uiScale;
		// Sheet configuration is normally reached from the window header, which
		// this window hides to show only the casing. Without a gear of its own
		// the Pip-Boy would be a one-way door: pick it as your sheet and there
		// is no way back to the system's. Gated exactly as core gates its own
		// header control, so a locked sheet stays locked.
		context.canLevelUp = actor.isOwner && PipBoyLevelUp.isReady(actor);
		context.canConfigureSheet = this.options.sheetConfig && this.isEditable
			&& !!actor.collection?.has(actor.id) && !actor.flags.core?.sheetLock;
		// POWER lamp glows while this actor's token light is on.
		const myToken = canvas?.scene ? this.#findMyToken(canvas.scene) : null;
		context.lightOn = myToken?.getFlag(MODULE_ID, "lightOn") === true;
		// Resolve to a root-absolute URL so the inline-style url() isn't broken by
		// Foundry's route prefix / trailing slash (relative url() 404s otherwise).
		const framePath = `modules/${MODULE_ID}/frames/pipboy-frame-${context.frameColor}.png`;
		context.frameSrc = foundry.utils.getRoute(framePath);
		context.tabs = TABS.map((t) => ({ ...t, active: t.id === this.#activeTab }));
		context.activeTab = this.#activeTab;

		context.radio = this.#prepareRadio();
		context.status = this.#prepareStatus(actor, sys);
		context.inventory = this.#prepareInventory(actor);
		context.data = this.#prepareData(actor, sys);
		context.map = this.#prepareMap();
		this.#mapStale = false;

		context.layout = PipBoyApp.layout;
		if (context.layout === "lonestar") {
			await LonestarCasing.ensureDefs();
			// Opening: start dark and come up. Switched to while open: already on.
			this.#casing ??= new LonestarCasing(this, { on: !options.isFirstRender });
			context.lonestar = this.#casing.context({ tabs: context.tabs, system: sys });
		}
		else if (this.#casing) {
			this.#casing.destroy();
			this.#casing = null;
		}

		return context;
	}

	#prepareRadio() {
		return {
			stations: PipBoyRadio.stations().map((p) => ({
				id: p.id,
				name: p.name,
				active: p.id === PipBoyRadio.station && PipBoyRadio.playing,
			})),
			nowPlaying: PipBoyRadio.nowPlaying,
			folderName: PipBoyRadio.folderName,
			volume: PipBoyRadio.volume,
			uiVolume: game.settings.get(MODULE_ID, "uiVolume") ?? 0.8,
		};
	}

	#prepareMap() {
		const isGM = game.user.isGM;
		const world = this.#worldMapData();
		const local = this.#localMapData();
		const worldAvailable = !!world;
		const localAvailable = !!local;

		// Resolve which mode to show (respecting the toggle, falling back sensibly).
		let mode = this.#mapMode;
		if (mode === "world" && !worldAvailable) mode = null;
		if (mode === "local" && !localAvailable) mode = null;
		if (!mode) mode = worldAvailable ? "world" : localAvailable ? "local" : "world";
		this.#mapMode = mode;

		const view = mode === "world" ? world : local;
		return {
			available: worldAvailable || localAvailable,
			worldAvailable,
			localAvailable,
			isWorld: mode === "world",
			isLocal: mode === "local",
			isGM,
			view,
		};
	}

	/** Fraction (0..1) of a token document's centre within a scene rect. */
	#tokenCenter(scene, token) {
		if (!token) return { fx: 0.5, fy: 0.5, hasToken: false };
		const dim = scene.dimensions;
		const grid = scene.grid?.size ?? dim?.size ?? 100;
		// v14 animates token.x/.y; movement.destination is the settled position.
		const pos = token.movement?.destination ?? token;
		const cx = (pos.x ?? token.x) + ((pos.width ?? token.width ?? 1) * grid) / 2;
		const cy = (pos.y ?? token.y) + ((pos.height ?? token.height ?? 1) * grid) / 2;
		return {
			fx: Math.clamp((cx - dim.sceneX) / dim.sceneWidth, 0, 1),
			fy: Math.clamp((cy - dim.sceneY) / dim.sceneHeight, 0, 1),
			hasToken: true,
		};
	}

	/** Find this Pip-Boy actor's token document on the given scene. */
	#findMyToken(scene) {
		const actor = this.actor;
		// Unlinked/synthetic token actor: it carries its own token document.
		if (actor.isToken && actor.token?.parent?.id === scene.id) return actor.token;
		// Active tokens for this actor on the current canvas.
		const active = actor.getActiveTokens?.(false, true) ?? [];
		const onScene = active.find((t) => t.parent?.id === scene.id);
		if (onScene) return onScene;
		// Fallback: match by base actor id within the scene's token collection.
		return scene.tokens.find((t) => t.actorId === actor.id) ?? null;
	}

	#resolveSrc(path) {
		if (!path) return null;
		return /^https?:|^data:/i.test(path) ? path : foundry.utils.getRoute(path);
	}

	/** Height / width of a scene's map rect, for sizing a background-less map. */
	#sceneAspect(scene) {
		const dim = scene?.dimensions;
		const w = Number(dim?.sceneWidth) || 0;
		const h = Number(dim?.sceneHeight) || 0;
		return w > 0 && h > 0 ? h / w : 1;
	}

	/** Scene tiles the GM tagged "Show on Pip-Boy map", in % of the scene rect.
	 *  Drawn inside the map canvas, so they pan/zoom and take the phosphor
	 *  treatment along with the scene image. */
	#sceneTiles(scene) {
		const dim = scene.dimensions;
		return scene.tiles.contents
			.filter((t) => !t.hidden && t.texture?.src && t.getFlag(MODULE_ID, "showOnMap"))
			.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || (a.elevation ?? 0) - (b.elevation ?? 0))
			.map((t) => {
				// Tiles are anchored at texture.anchorX/Y (default 0.5 = centre).
				// x/y is where the anchor sits, so shift back to the top-left
				// corner for CSS.
				const ax = t.texture?.anchorX ?? 0;
				const ay = t.texture?.anchorY ?? 0;
				return {
					src: this.#resolveSrc(t.texture.src),
					left: (100 * (t.x - ax * t.width - dim.sceneX)) / dim.sceneWidth,
					top: (100 * (t.y - ay * t.height - dim.sceneY)) / dim.sceneHeight,
					width: (100 * t.width) / dim.sceneWidth,
					height: (100 * t.height) / dim.sceneHeight,
					rotation: t.rotation ?? 0,
					originX: ax * 100,
					originY: ay * 100,
					alpha: t.alpha ?? 1,
				};
			});
	}

	/** GM-configured world map: a chosen scene centred on the party token. */
	#worldMapData() {
		if (!game.settings.get(MODULE_ID, "worldMapEnabled")) return null;
		const scene = game.scenes.get(game.settings.get(MODULE_ID, "worldMapSceneId"));
		if (!scene) return null;
		const bg = scene.firstLevel?.background?.src ?? null;
		const tiles = this.#sceneTiles(scene);
		// A scene built purely from tagged tiles has no background image but is
		// still a perfectly good map.
		if (!bg && !tiles.length) return null;
		const actorId = game.settings.get(MODULE_ID, "worldMapActorId");
		const token = actorId ? scene.tokens.find((t) => t.actorId === actorId) : null;
		const { fx, fy, hasToken } = this.#tokenCenter(scene, token);
		return {
			bgSrc: bg ? this.#resolveSrc(bg) : null,
			aspect: this.#sceneAspect(scene),
			tiles,
			fx, fy, hasToken,
			sceneName: scene.name,
			defaultZoom: game.settings.get(MODULE_ID, "worldMapZoom") || 1.5,
		};
	}

	/** Local map: the active scene centred on this character's token. Only the
	 *  scene background art is shown — no tokens — so nothing hostile leaks. */
	#localMapData() {
		const scene = canvas?.scene;
		if (!scene) return null;
		const bg = scene.firstLevel?.background?.src ?? null;
		const tiles = this.#sceneTiles(scene);
		if (!bg && !tiles.length) return null;
		const { fx, fy, hasToken } = this.#tokenCenter(scene, this.#findMyToken(scene));
		return {
			bgSrc: bg ? this.#resolveSrc(bg) : null,
			aspect: this.#sceneAspect(scene),
			tiles,
			fx, fy, hasToken,
			sceneName: scene.name,
			defaultZoom: 2.5,
		};
	}

	#prepareStatus(actor, sys) {
		const value = sys.health?.value ?? 0;
		const max = sys.health?.max ?? 0;
		const pct = max > 0 ? Math.clamp(Math.round((value / max) * 100), 0, 100) : 0;

		// Vault-Boy-style body figure: one masked layer per limb, coloured by the
		// limb's status. Reuses the fallout system's own body art (600x600 layers).
		const bodyType = actor.type === "robot" ? "robot" : "character";
		const bodyFigure = LIMBS.map((key) => {
			const status = sys.body_parts?.[key]?.status ?? "healthy";
			return {
				key,
				status,
				src: foundry.utils.getRoute(
					`systems/fallout/assets/ui/pipboy-body/${bodyType}/${status}/${key}.png`,
				),
			};
		});

		const special = SPECIAL.map(([key, label, letter]) => ({
			key,
			label,
			letter,
			value: sys.attributes?.[key]?.value ?? 0,
		}));

		const limbs = LIMBS.map((key) => {
			const bp = sys.body_parts?.[key] ?? {};
			const injuries = Array.isArray(bp.injuries) ? bp.injuries : [];
			return {
				key,
				label: game.i18n.localize(`FALLOUT.BODYLOCATION.character.${key}`),
				status: bp.status ?? "healthy",
				injuryOpen: bp.injuryOpenCount ?? 0,
				injuryTreated: bp.injuryTreatedCount ?? 0,
				// Clickable injury slots (0 none, 1 wounded, 2 crippled).
				injuries: injuries.map((value, index) => ({ index, value })),
			};
		});

		// Per-limb damage resistances (armour included — the system derives these
		// from equipped apparel in _calculateCharacterBodyResistance).
		const resistances = LIMBS.map((key) => {
			const r = sys.body_parts?.[key]?.resistance ?? {};
			return {
				key,
				label: game.i18n.localize(`FALLOUT.BODYLOCATION.character.${key}`),
				physical: r.physical ?? 0,
				energy: r.energy ?? 0,
				radiation: r.radiation ?? 0,
				poison: r.poison ?? 0,
			};
		});

		// Equipped + powered power-armor pieces by location. `outfittedLocations`
		// is system-derived: false, or a plain-object copy of the apparel item.
		const paPieces = LIMBS.map((key) => {
			const loc = sys.outfittedLocations?.[key];
			if (!loc || loc.system?.apparelType !== "powerArmor") return null;
			const paValue = loc.system.health?.value ?? 0;
			const paMax = loc.system.health?.max ?? 0;
			return {
				key,
				label: game.i18n.localize(`FALLOUT.BODYLOCATION.character.${key}`),
				itemId: loc._id,
				name: loc.name,
				value: paValue,
				max: paMax,
				pct: paMax > 0 ? Math.clamp(Math.round((paValue / paMax) * 100), 0, 100) : 0,
			};
		}).filter(Boolean);

		// Equipped power-armor frames: shown even when unpowered (unpowered
		// armor drops out of `outfittedLocations`, so the frame row is what
		// lets you power it back up from the Pip-Boy).
		const paFrames = actor.items
			.filter((i) => i.type === "apparel"
				&& i.system?.apparelType === "powerArmor"
				&& i.system?.powerArmor?.isFrame === true
				&& i.system?.equipped === true
				&& i.system?.stashed !== true)
			.map((i) => ({
				id: i.id,
				name: i.name,
				powered: i.system.powerArmor.powered === true,
			}));

		const powerArmor = {
			frames: paFrames,
			pieces: paPieces,
			available: paFrames.length > 0 || paPieces.length > 0,
		};

		// Favourites: the system's own per-item `favorite` flag (toggled from
		// the character sheet's inventory), split for quick access.
		const favorites = { weapons: [], consumables: [] };
		for (const item of actor.items) {
			if (!item.system?.favorite) continue;
			const isWeapon = item.type === "weapon";
			const isConsumable = item.type === "consumable";
			if (!isWeapon && !isConsumable) continue;
			const quantity = item.system.quantity;
			if (isConsumable && typeof quantity === "number" && quantity <= 0) continue;
			(isWeapon ? favorites.weapons : favorites.consumables).push({
				id: item.id,
				name: item.name,
				img: item.img,
				quantity: quantity ?? null,
				subtitle: this.#itemSubtitle(item),
				equipped: item.system.equipped === true,
			});
		}
		for (const list of Object.values(favorites)) {
			list.sort((a, b) => a.name.localeCompare(b.name));
		}
		favorites.any = favorites.weapons.length > 0 || favorites.consumables.length > 0;

		return {
			health: { value, max, pct },
			actions: this.#prepareActions(actor),
			favorites,
			resistances,
			powerArmor,
			radiation: sys.radiation ?? 0,
			luckPoints: sys.luckPoints ?? 0,
			defense: sys.defense?.value ?? 0,
			initiative: sys.initiative?.value ?? 0,
			caps: sys.currency?.caps ?? 0,
			carryWeight: {
				// `total` = weight currently carried; `value` = max capacity.
				current: sys.carryWeight?.total ?? 0,
				max: sys.carryWeight?.value ?? 0,
				level: sys.encumbranceLevel ?? sys.carryWeight?.encumbranceLevel ?? 0,
			},
			special,
			limbs,
			bodyType,
			bodyFigure,
			conditions: this.#prepareConditions(sys.conditions ?? {}),
		};
	}

	/** AP cost of an extra action: a major action costs 2 AP, a minor 1 AP. */
	static ACTION_COST = { major: 2, minor: 1 };

	/** Remaining actions this round. A character gets one major and one minor
	 *  action per turn; the stored round stamp makes them reset themselves when
	 *  the combat round moves on (and outside combat they're always fresh). */
	#prepareActions(actor) {
		if (!game.settings.get(MODULE_ID, "actionTracking")) return null;
		const round = game.combat?.round ?? 0;
		const stored = actor.getFlag(MODULE_ID, "actions");
		const fresh = stored?.round !== round;
		const major = fresh ? 1 : (stored.major ?? 1);
		const minor = fresh ? 1 : (stored.minor ?? 1);
		return {
			round, major, minor,
			// Aim is a minor action that benefits the NEXT attack; it clears
			// when that attack is rolled or when the round moves on.
			aiming: fresh ? false : (stored.aiming === true),
			majorSpent: major <= 0,
			minorSpent: minor <= 0,
			// Only surface a count when extra actions have been bought.
			majorCount: major > 1 ? major : 0,
			minorCount: minor > 1 ? minor : 0,
		};
	}

	/** Persist remaining actions for this round. */
	async #setActions(next) {
		await this.actor.setFlag(MODULE_ID, "actions", {
			round: game.combat?.round ?? 0,
			major: Math.max(0, next.major),
			minor: Math.max(0, next.minor),
			aiming: next.aiming === true,
		});
	}

	/** Is this character currently aiming? (Drives the Accurate quality.) */
	get isAiming() {
		return this.#prepareActions(this.actor)?.aiming === true;
	}

	/** Spend one action of `kind`, offering to buy another with AP when none
	 *  remain. Resolves true if an action was available (or bought). */
	async spendAction(kind) {
		if (!game.settings.get(MODULE_ID, "actionTracking")) return true;
		const actions = this.#prepareActions(this.actor);
		if (!actions) return true;
		if (actions[kind] > 0) {
			await this.#setActions({ ...actions, [kind]: actions[kind] - 1 });
			return true;
		}
		return this.#buyAction(kind, { consume: true });
	}

	/** Buy an extra action with AP. With `consume`, the bought action is used
	 *  immediately rather than banked. */
	async #buyAction(kind, { consume = false } = {}) {
		const cost = PipBoyApp.ACTION_COST[kind];
		const pool = game.user.isGM ? "gmAP" : "partyAP";
		const available = Number(game.settings.get("fallout", pool) ?? 0);
		const label = kind === "major" ? "major" : "minor";
		if (available < cost) {
			ui.notifications?.warn(
				`No ${label} action left, and not enough AP to buy one (needs ${cost}, pool has ${available}).`);
			return false;
		}
		const confirmed = await foundry.applications.api.DialogV2.confirm({
			window: { title: "Buy Action" },
			content: `<p>No ${label} action remaining. Spend <strong>${cost} AP</strong> `
				+ `for an extra ${label} action? (Pool: ${available})</p>`,
			rejectClose: false,
		});
		if (!confirmed) return false;
		fallout.APTrackerV2?.adjustAP(pool, -cost);
		const actions = this.#prepareActions(this.actor);
		if (!consume) await this.#setActions({ ...actions, [kind]: actions[kind] + 1 });
		await ChatMessage.create({
			speaker: ChatMessage.getSpeaker({ actor: this.actor }),
			content: `<p><strong>${this.actor.name}</strong> spends <strong>${cost} AP</strong> `
				+ `for an extra ${label} action.</p>`,
		});
		return true;
	}

	#prepareConditions(conditions) {
		const F = CONFIG.FALLOUT ?? {};
		const text = (map, value) => {
			const key = map?.[value ?? 0];
			return key ? game.i18n.localize(key) : String(value ?? 0);
		};
		// Hunger/thirst/sleep render as selectors; a missing config map falls
		// back to plain text.
		const select = (map, current) => {
			const entries = Object.entries(map ?? {});
			if (!entries.length) return null;
			return entries.map(([n, key]) => ({
				value: n,
				label: game.i18n.localize(key),
				selected: Number(n) === Number(current ?? 0),
			}));
		};
		return [
			{ key: "hunger", label: "Hunger", value: text(F.HUNGER_BY_NUMBER, conditions.hunger), options: select(F.HUNGER_BY_NUMBER, conditions.hunger) },
			{ key: "thirst", label: "Thirst", value: text(F.THIRST_BY_NUMBER, conditions.thirst), options: select(F.THIRST_BY_NUMBER, conditions.thirst) },
			{ key: "sleep", label: "Sleep", value: text(F.SLEEP_BY_NUMBER, conditions.sleep), options: select(F.SLEEP_BY_NUMBER, conditions.sleep) },
			{ key: "fatigue", label: "Fatigue", value: conditions.fatigue ?? 0, editPath: "system.conditions.fatigue", editLabel: "FATIGUE" },
			{ key: "intoxication", label: "Intoxication", value: conditions.intoxication ?? 0, editPath: "system.conditions.intoxication", editLabel: "INTOXICATION" },
		];
	}

	#prepareInventory(actor) {
		const groups = {
			weapon: { label: "Weapons", icon: "fa-gun", items: [] },
			apparel: { label: "Apparel", icon: "fa-shirt", items: [] },
			aid: { label: "Aid", icon: "fa-kit-medical", items: [] },
			ammo: { label: "Ammo", icon: "fa-bomb", items: [] },
			misc: { label: "Misc", icon: "fa-boxes-stacked", items: [] },
		};

		const APPAREL = new Set(["apparel", "apparel_mod", "robot_armor"]);
		const AID = new Set(["consumable", "books_and_magz", "disease", "addiction"]);
		const MISC = new Set(["miscellany", "object_or_structure", "weapon_mod", "robot_mod"]);

		for (const item of actor.items) {
			const isys = item.system ?? {};
			// Hide depleted stacks (quantity 0) from the list.
			if (typeof isys.quantity === "number" && isys.quantity <= 0) continue;

			const entry = {
				id: item.id,
				name: item.name,
				img: item.img,
				type: item.type,
				isWeapon: item.type === "weapon",
				isConsumable: item.type === "consumable",
				quantity: isys.quantity ?? null,
				weight: isys.weight ?? null,
				equippable: typeof isys.equipped === "boolean",
				equipped: isys.equipped === true,
				favorite: isys.favorite === true,
				subtitle: this.#itemSubtitle(item),
			};

			if (item.type === "weapon") groups.weapon.items.push(entry);
			else if (APPAREL.has(item.type)) groups.apparel.items.push(entry);
			else if (item.type === "ammo") groups.ammo.items.push(entry);
			else if (AID.has(item.type)) groups.aid.items.push(entry);
			else if (MISC.has(item.type)) groups.misc.items.push(entry);
		}

		const sections = Object.entries(groups)
			.map(([key, g]) => ({ key, ...g, count: g.items.length }))
			.filter((g) => g.items.length > 0);

		// Use the system's own carried-weight total (includes junk + materials).
		const cw = actor.system?.carryWeight ?? {};
		return {
			sections,
			carriedWeight: cw.total ?? 0,
			maxWeight: cw.value ?? 0,
		};
	}

	#itemSubtitle(item) {
		const s = item.system ?? {};
		switch (item.type) {
			case "weapon": {
				const types = Object.entries(s.damage?.damageType ?? {})
					.filter(([, on]) => on)
					.map(([t]) => t.charAt(0).toUpperCase());
				const dmg = s.damage?.rating ?? 0;
				return `DMG ${dmg}${types.length ? ` (${types.join("/")})` : ""}`;
			}
			case "apparel":
				return s.apparelType ? String(s.apparelType) : "";
			case "consumable":
				return s.consumableType ? String(s.consumableType) : "";
			case "ammo": {
				const shots = s.shots;
				return shots ? `${shots.current ?? 0}/${shots.max ?? 0} shots` : "";
			}
			default:
				return "";
		}
	}

	#prepareData(actor, sys) {
		const skills = actor.items
			.filter((i) => i.type === "skill")
			.map((i) => ({
				id: i.id,
				name: i.name,
				rank: i.system?.value ?? 0,
				tagged: i.system?.tag === true,
				attribute: (i.system?.defaultAttribute ?? "").toUpperCase(),
			}))
			.sort((a, b) => a.name.localeCompare(b.name));

		const perks = actor.items
			.filter((i) => i.type === "perk")
			.map((i) => ({
				id: i.id,
				name: i.name,
				img: i.img,
				rank: i.system?.rank?.value ?? 0,
				rankMax: i.system?.rank?.max ?? 1,
				multiRank: (i.system?.rank?.max ?? 1) > 1,
			}))
			.sort((a, b) => a.name.localeCompare(b.name));

		const traits = actor.items
			.filter((i) => i.type === "trait")
			.map((i) => ({ id: i.id, name: i.name, img: i.img }));

		// Active effects (own + transferred from items), grouped the same way as
		// the system sheet: temporary, then passive, then inactive (disabled).
		const effects = [];
		const effectSource = actor.allApplicableEffects?.() ?? actor.effects;
		for (const e of effectSource) {
			const state = e.disabled ? "inactive" : e.isTemporary ? "temporary" : "passive";
			effects.push({
				id: e.id,
				name: e.name,
				img: e.img,
				state,
				showState: state !== "temporary",
				duration: state === "temporary" ? (e.duration?.label ?? "") : "",
			});
		}
		const stateOrder = { temporary: 0, passive: 1, inactive: 2 };
		effects.sort((a, b) =>
			stateOrder[a.state] - stateOrder[b.state] || a.name.localeCompare(b.name));

		return {
			effects,
			level: sys.level?.value ?? 1,
			nextLevel: (Number(sys.level?.value) || 1) + 1,
			currentXP: sys.level?.currentXP ?? 0,
			nextLevelXP: sys.level?.nextLevelXP ?? 0,
			origin: sys.origin ?? "",
			skills,
			perks,
			traits,
			attrs: SPECIAL.map(([key, label, letter]) => ({ key, label, letter })),
		};
	}

	/* -------------------------------------------- */
	/*  Rendering                                    */
	/* -------------------------------------------- */

	_onFirstRender(context, options) {
		super._onFirstRender(context, options);
		// Pip-Boy activation sound when the window first opens. The Lonestar
		// Edition plays it once its arm is up, with the boot (see _onRender).
		if (!this.#casing) PipBoyApp.playSound("activate");

		// Generic "select" blip for clicked controls, bound once to the
		// persistent root element. Tabs and the POWER lamp are excluded —
		// they play their own dedicated sounds.
		const OWN_SOUND_ACTIONS = new Set([
			"switchTab", "toggleLight", "zoomMap", "tuneStation", "stopRadio",
		]);
		this.element.addEventListener("click", (event) => {
			const target = event.target.closest?.("[data-action]");
			if (!target || !this.element.contains(target)) return;
			if (OWN_SOUND_ACTIONS.has(target.dataset.action)) return;
			PipBoyApp.playSound("select");
		});

		// Dropping an Item onto the Pip-Boy adds it to this character. Bound
		// once to the persistent root element.
		const DragDropCls = foundry.applications.ux?.DragDrop ?? DragDrop;
		new DragDropCls({
			dropSelector: null,
			callbacks: { drop: this.#onDropItem.bind(this) },
		}).bind(this.element);

		// PIP-OS boot sequence over the CRT, timed to the activation sound.
		if (!this.#casing && game.settings.get(MODULE_ID, "bootScreen")) this.#runBootSequence();
	}

	/** Dropping an Item (from the sidebar, a compendium, or another actor's
	 *  sheet) onto the Pip-Boy adds a copy to this character — the same result
	 *  as dropping it on the character sheet. */
	async #onDropItem(event) {
		const TextEditorCls = foundry.applications.ux?.TextEditor?.implementation ?? TextEditor;
		const data = TextEditorCls.getDragEventData(event);
		if (data?.type !== "Item") return;
		const item = await Item.implementation.fromDropData(data);
		if (!item) return;
		// Re-dropping the actor's own item would only duplicate it — ignore.
		if (item.parent?.uuid === this.actor.uuid) return;
		if (!this.actor.isOwner) {
			ui.notifications?.warn(`You do not have permission to modify ${this.actor.name}.`);
			return;
		}
		await this.actor.createEmbeddedDocuments("Item", [item.toObject()]);
		PipBoyApp.playSound("select");
		ui.notifications?.info(`${item.name} added to ${this.actor.name}.`);
	}

	/** Live boot-sequence overlay element while the boot animation runs. */
	#bootEl = null;

	/** Resolves the promise `#runBootSequence` returned, however the boot ends. */
	#bootDone = null;

	/** The classic FO3 PIP-OS boot readout. */
	static #BOOT_OS_LINES = [
		"*************** PIP-OS(R) V7.1.0.8 ***************",
		"",
		"COPYRIGHT 2075 ROBCO(R)",
		"LOADER V1.1",
		"EXEC VERSION 41.10",
		"64k RAM SYSTEM",
		"38911 BYTES FREE",
		"NO HOLOTAPE FOUND",
		"LOAD ROM(1): DEITRIX 303",
	];

	static #BOOT_POOL = [
		"CHECK RAM BANK", "RIB CONTROLLER", "EM WAVEGUIDE", "VAULT-TEC HOOKUP",
		"BIOMETRIC SEAL", "GEIGER COUNTER", "HOLOTAPE DECK", "CATHODE ARRAY",
		"PHOSPHOR GRID", "AUDIO DRIVER", "SENSOR RELAY", "POWER CELL",
	];

	static #bootLine() {
		const hex = () => Math.floor(Math.random() * 0x10000)
			.toString(16).toUpperCase().padStart(4, "0");
		const item = PipBoyApp.#BOOT_POOL[
			Math.floor(Math.random() * PipBoyApp.#BOOT_POOL.length)];
		return `0x${hex()}:${hex()}  ${item} ... OK`;
	}

	/** FO3-style boot: ~2.5s of fast POST diagnostics, then the PIP-OS header
	 *  line by line, then a blinking "Initiating..." — ending together with the
	 *  ~5.15s Boot Sequence activation sound. Click the screen to skip.
	 *
	 *  `onHeader` is called as the PIP-OS header starts (the Lonestar Edition's
	 *  readout comes on then). The returned promise resolves when the boot ends,
	 *  whether it ran out, was skipped or the window closed. */
	#runBootSequence({ onHeader } = {}) {
		const screen = this.element?.querySelector(".pipboy-screen");
		if (!screen || this.#bootEl) return Promise.resolve();
		const done = new Promise((resolve) => { this.#bootDone = resolve; });
		this.#bootSteps(screen, onHeader);
		return done;
	}

	async #bootSteps(screen, onHeader) {
		const el = document.createElement("div");
		el.className = "pipboy-boot";
		el.addEventListener("click", () => this.#endBootSequence());
		screen.appendChild(el);
		this.#bootEl = el;

		const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		const t0 = performance.now();

		// Phase 1: POST diagnostics scrolling by.
		const scroll = document.createElement("div");
		scroll.className = "pip-boot-scroll";
		el.appendChild(scroll);
		while (performance.now() - t0 < 2500) {
			if (this.#bootEl !== el) return;
			const line = document.createElement("div");
			line.textContent = PipBoyApp.#bootLine();
			scroll.appendChild(line);
			scroll.scrollTop = scroll.scrollHeight;
			await wait(18 + Math.random() * 40);
		}
		if (this.#bootEl !== el) return;

		// Phase 2: the PIP-OS header, one line at a time.
		scroll.remove();
		onHeader?.();
		const os = document.createElement("div");
		os.className = "pip-boot-os";
		el.appendChild(os);
		for (const text of PipBoyApp.#BOOT_OS_LINES) {
			if (this.#bootEl !== el) return;
			const line = document.createElement("div");
			line.textContent = text || " ";
			os.appendChild(line);
			await wait(130);
		}
		if (this.#bootEl !== el) return;

		// Phase 3: blinking cursor until the activation sound finishes.
		const init = document.createElement("div");
		init.className = "pip-boot-init";
		init.textContent = "Initiating...";
		os.appendChild(init);
		await wait(Math.max(300, 5150 - (performance.now() - t0)));
		if (this.#bootEl === el) this.#endBootSequence();
	}

	#endBootSequence() {
		this.#bootEl?.remove();
		this.#bootEl = null;
		const done = this.#bootDone;
		this.#bootDone = null;
		done?.();
	}

	/** A redraw replaces the whole screen. Where it is scrolled to is read off
	 *  the screen itself, here, as the old one goes: the browser reports a
	 *  scroll at its next frame, and a redraw that comes before that frame
	 *  (the canvas busy with tokens walking, the window in the background)
	 *  would put the screen back at a place it had already left, or at the top. */
	_replaceHTML(result, content, options) {
		this.#keepScroll();
		return super._replaceHTML(result, content, options);
	}

	#keepScroll() {
		const root = this.element;
		if (!root) return;
		// Only what is laid out can say where it is: a hidden pane, or a
		// minimized window, reads as the top whatever it was left at.
		const pane = root.querySelector(".pip-pane.active");
		if (pane?.clientHeight) this.#scroll[pane.dataset.tabContent] = pane.scrollTop;
		// The readout is filled a moment after a redraw and is at its top until
		// then, so only a place further down is taken from it.
		const infoBody = root.querySelector(".pip-info-body");
		if (infoBody?.scrollTop && this.#infoItemId && !this.#infoScrollFrozen) {
			this.#infoScroll = { id: this.#infoItemId, top: infoBody.scrollTop };
		}
	}

	_onRender(context, options) {
		super._onRender(context, options);

		// A re-render mid-boot rebuilds the screen; keep the overlay attached
		// (the animation loop holds a reference and carries on unbroken).
		if (this.#bootEl && !this.#bootEl.isConnected) {
			this.element?.querySelector(".pipboy-screen")?.appendChild(this.#bootEl);
		}
		// Same for the level-up wizard: an actor update mid-wizard must not
		// throw away choices the player has made but not yet confirmed.
		this.#levelUpWizard?.reattach();

		// Track each pane's scroll so it can be restored across re-renders. A
		// scroll still waiting to be reported when its pane is replaced is
		// reported afterwards, by a pane that is gone and reads as the top.
		for (const pane of this.element.querySelectorAll(".pip-pane")) {
			pane.addEventListener(
				"scroll",
				() => {
					if (pane.isConnected) this.#scroll[pane.dataset.tabContent] = pane.scrollTop;
				},
				{ passive: true },
			);
		}

		// And the readout's, for the item it is showing.
		const infoBody = this.element.querySelector(".pip-info-body");
		infoBody?.addEventListener("scroll", () => {
			if (!this.#infoItemId || this.#infoScrollFrozen || !infoBody.isConnected) return;
			this.#infoScroll = { id: this.#infoItemId, top: infoBody.scrollTop };
		}, { passive: true });

		this.#applyActiveTab(this.element);

		// Right-click a skill to reveal its attribute picker and rank editor.
		for (const row of this.element.querySelectorAll(".pip-skill")) {
			const id = row.dataset.itemId;
			if (this.#openSkills.has(id)) row.classList.add("show-attrs");
			row.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				const open = row.classList.toggle("show-attrs");
				if (open) this.#openSkills.add(id);
				else this.#openSkills.delete(id);
			});
		}

		// Hovering a GM-tagged tile on the MAP tab plays the map-rollover blip.
		for (const tile of this.element.querySelectorAll(".pip-map-tile")) {
			tile.addEventListener("mouseenter", () => PipBoyApp.playSound("rollover"));
		}

		// Volume sliders: live-adjust while dragging, persist on release.
		for (const slider of this.element.querySelectorAll(".pip-volume-slider")) {
			slider.addEventListener("input", (event) => {
				if (event.currentTarget.dataset.volume === "radio") {
					PipBoyRadio.setVolume(Number(event.currentTarget.value));
				}
			});
			slider.addEventListener("change", (event) => {
				const key = event.currentTarget.dataset.volume === "radio" ? "radioVolume" : "uiVolume";
				game.settings.set(MODULE_ID, key, Number(event.currentTarget.value));
			});
		}

		// Right-click an inventory item: Drop / Transfer / Delete context menu.
		for (const row of this.element.querySelectorAll(".pip-item[data-item-id]")) {
			row.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				event.stopPropagation();
				this.#openItemMenu(row, event);
			});
		}

		// Right-click editable stats (RADS / LUCK / CAPS / LEVEL / XP): open a
		// small fly-out with a number input that writes back to the actor.
		for (const el of this.element.querySelectorAll(".pip-editable")) {
			el.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				event.stopPropagation();
				this.#openEditFlyout(el);
			});
		}

		// NEEDS selectors (hunger/thirst/sleep) write straight back to the actor;
		// the updateActor hook re-renders every open Pip-Boy.
		for (const sel of this.element.querySelectorAll(".pip-need-select")) {
			sel.addEventListener("change", (event) => {
				const key = event.currentTarget.dataset.key;
				if (!key) return;
				this.actor.update({
					[`system.conditions.${key}`]: Number(event.currentTarget.value) || 0,
				});
			});
		}

		if (this.#activeTab === "map") this.#layoutMap();

		// The Lonestar Edition's casing: its lever, meter and power, and on
		// opening, the arm coming up and the boot.
		this.element.classList.toggle("pip-lonestar-app", !!this.#casing);
		if (this.#casing) {
			this.#casing.attach(this.element);
			if (options.isFirstRender) {
				this.#casing.bringUp({
					boot: game.settings.get(MODULE_ID, "bootScreen") ? (opts) => this.#runBootSequence(opts) : null,
					activate: () => PipBoyApp.playSound("activate"),
				});
			}
		}
	}

	/** Removes the open pop-up — edit fly-out OR item context menu — and its
	 *  document listener, if any. Only one pop-up is ever open at a time. */
	#editFlyoutCleanup = null;

	#closeEditFlyout() {
		// Cleared first: if a cleanup ever throws, the pop-up must not be left
		// permanently wedged shut with its document listener still attached.
		const cleanup = this.#editFlyoutCleanup;
		this.#editFlyoutCleanup = null;
		cleanup?.();
		// Catch up on anything that changed while it was open.
		if (this.#renderHeld) {
			this.#renderHeld = false;
			this.render();
		}
	}

	/* -------------------------------------------- */
	/*  Routine re-renders                           */
	/* -------------------------------------------- */

	/** A routine re-render came in while a pop-up was open. */
	#renderHeld = false;

	/** The pending merged re-render, while one is waiting. */
	#queuedRender = null;

	/** Re-renders this close together become one. */
	static #RENDER_MERGE_MS = 50;

	/** Render options a routine re-render may carry: what core passes when a
	 *  document changes. Anything else is a deliberate render and goes ahead. */
	static #ROUTINE_KEYS = new Set(["force", "renderContext", "renderData"]);

	/** Routine re-renders (a document changing, a hook, a setting) arrive in
	 *  bursts and from other players at any moment: core and our own hooks both
	 *  re-render on one update, and a token move is an update and a move. They
	 *  are merged into one, and held while a pop-up is open so another player's
	 *  action doesn't close the fly-out or menu the player is using. */
	render(options = {}, _options = {}) {
		const opts = typeof options === "boolean" ? { ..._options, force: options } : (options ?? {});
		const routine = this.rendered && !opts.force
			&& Object.keys(opts).every((key) => PipBoyApp.#ROUTINE_KEYS.has(key));
		if (!routine) return super.render(options, _options);
		if (this.#editFlyoutCleanup) {
			this.#renderHeld = true;
			return Promise.resolve(this);
		}
		this.#queuedRender ??= new Promise((resolve) => {
			setTimeout(() => {
				this.#queuedRender = null;
				if (!this.rendered) return resolve(this);
				if (this.#editFlyoutCleanup) {
					this.#renderHeld = true;
					return resolve(this);
				}
				super.render({ force: false }).then(resolve, (err) => {
					console.error(err);
					resolve(this);
				});
			}, PipBoyApp.#RENDER_MERGE_MS);
		});
		return this.#queuedRender;
	}

	/** Fly-out editor for a `.pip-editable` element: number input prefilled with
	 *  the actor's current value at `data-edit-path`; Enter/✓ commits, Escape or
	 *  clicking elsewhere cancels. */
	/** The host element whose edit fly-out is currently open, if any. */
	#editHost = null;

	#openEditFlyout(host) {
		// Right-clicking the host again while open just closes it.
		const wasOpenHere = this.#editHost === host;
		this.#closeEditFlyout();
		if (wasOpenHere) return;

		const path = host.dataset.editPath;
		if (!path) return;
		// Edit an embedded item when data-edit-item-id is set, else the actor.
		const doc = host.dataset.editItemId
			? this.actor.items.get(host.dataset.editItemId)
			: this.actor;
		if (!doc) return;
		const current = Number(foundry.utils.getProperty(doc, path) ?? 0);
		const min = host.dataset.editMin ?? "0";
		const max = host.dataset.editMax;

		const flyout = document.createElement("div");
		flyout.className = "pip-edit-flyout";
		flyout.innerHTML = `
			<span class="pip-edit-label">${host.dataset.editLabel ?? ""}</span>
			<button type="button" class="pip-edit-step" data-step="-1" tabindex="-1"
				aria-label="Decrease">&minus;</button>
			<input type="number" step="1" min="${min}"${max != null ? ` max="${max}"` : ""} value="${current}" />
			<button type="button" class="pip-edit-step" data-step="1" tabindex="-1"
				aria-label="Increase">+</button>
			<button type="button" class="pip-edit-ok" aria-label="Apply"><i class="fas fa-check"></i></button>`;
		// The fly-out lives on the CRT content layer, NOT inside the scrollable
		// tab pane: in the pane it gets clipped at the pane box and its right
		// overhang widens the pane into a horizontal scrollbar. On the content
		// layer it can be clamped to the screen precisely.
		const content = this.element.querySelector(".pipboy-content");
		if (!content) return;
		content.appendChild(flyout);
		const cRect = content.getBoundingClientRect();
		const hRect = host.getBoundingClientRect();
		const fRect = flyout.getBoundingClientRect();
		// Clamp horizontally to the pane's visible text column (clientWidth
		// excludes its scrollbar), not the full screen glass.
		const pane = host.closest(".pip-pane") ?? content;
		const pRect = pane.getBoundingClientRect();
		const minLeft = (pRect.left - cRect.left) + 2;
		const maxRight = (pRect.left - cRect.left) + pane.clientWidth - 2;
		let left = (hRect.left - cRect.left) + hRect.width / 2 - fRect.width / 2;
		left = Math.max(minLeft, Math.min(left, maxRight - fRect.width));
		let top = (hRect.bottom - cRect.top) + 4;
		// Not enough room below the host: open upward instead.
		if (top + fRect.height > cRect.height - 6) {
			top = (hRect.top - cRect.top) - fRect.height - 4;
		}
		flyout.style.left = `${left}px`;
		flyout.style.top = `${top}px`;

		// Suppress the "Right-click to edit" tooltip while the fly-out is open —
		// hovering the fly-out re-anchors it on top of the input otherwise.
		const tooltipText = host.dataset.tooltip;
		if (tooltipText) {
			delete host.dataset.tooltip;
			game.tooltip?.deactivate?.();
		}

		const input = flyout.querySelector("input");
		/** Stops any press-and-hold repeat still running. */
		const stopSteppers = [];
		const onDocDown = (event) => {
			if (!flyout.contains(event.target)) this.#closeEditFlyout();
		};
		document.addEventListener("pointerdown", onDocDown, true);
		this.#editHost = host;
		this.#editFlyoutCleanup = () => {
			for (const stop of stopSteppers) stop();
			document.removeEventListener("pointerdown", onDocDown, true);
			if (tooltipText && host.isConnected) host.dataset.tooltip = tooltipText;
			flyout.remove();
			this.#editHost = null;
		};

		// The ± buttons only move the field — the value is still written on ✓ or
		// Enter, so a run of presses is one update rather than one per press.
		const clamp = (v) => {
			let n = Math.max(Number(min), Number.isFinite(v) ? v : Number(min));
			if (max != null) n = Math.min(Number(max), n);
			return n;
		};
		const syncSteps = () => {
			const v = clamp(Math.round(Number(input.value)));
			for (const btn of flyout.querySelectorAll(".pip-edit-step")) {
				const dir = Number(btn.dataset.step);
				btn.disabled = (dir < 0 && v <= Number(min))
					|| (dir > 0 && max != null && v >= Number(max));
			}
		};
		const stepBy = (dir, big) => {
			input.value = String(clamp(Math.round(Number(input.value) || 0) + dir * (big ? 10 : 1)));
			syncSteps();
		};
		for (const btn of flyout.querySelectorAll(".pip-edit-step")) {
			const dir = Number(btn.dataset.step);
			let delay = null;
			let repeat = null;
			const stop = () => {
				clearTimeout(delay);
				clearInterval(repeat);
				delay = repeat = null;
			};
			stopSteppers.push(stop);
			btn.addEventListener("pointerdown", (event) => {
				if (event.button !== 0) return;
				const big = event.shiftKey;
				stepBy(dir, big);
				// Hold to run the number up, so a stack of 200 isn't 200 clicks.
				delay = setTimeout(() => { repeat = setInterval(() => stepBy(dir, big), 70); }, 400);
			});
			for (const type of ["pointerup", "pointerleave", "pointercancel"]) {
				btn.addEventListener(type, stop);
			}
		}
		input.addEventListener("input", syncSteps);
		syncSteps();

		const commit = async () => {
			let value = Math.max(Number(min), Number(input.value));
			if (max != null) value = Math.min(Number(max), value);
			this.#closeEditFlyout();
			if (!Number.isFinite(value) || value === current) return;
			// Another player may have deleted the item while the fly-out was open.
			if (doc !== this.actor && !this.actor.items.has(doc.id)) return;
			PipBoyApp.playSound("select");
			await doc.update({ [path]: value });
		};
		flyout.querySelector(".pip-edit-ok").addEventListener("click", commit);
		// Keep clicks inside the fly-out from triggering the host's own actions.
		flyout.addEventListener("click", (event) => event.stopPropagation());
		flyout.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			event.stopPropagation();
		});
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				commit();
			} else if (event.key === "Escape") {
				event.stopPropagation();
				this.#closeEditFlyout();
			}
		});
		input.focus();
		input.select();
	}

	/** Right-click context menu for an inventory item: Drop / Transfer / Delete. */
	#openItemMenu(row, event) {
		this.#closeEditFlyout();
		const item = this.actor.items.get(row.dataset.itemId);
		if (!item) return;

		// Favourites only make sense for the things the FAVORITES section shows.
		const favouritable = ["weapon", "consumable"].includes(item.type);
		const isFavourite = item.system?.favorite === true;
		const favouriteEntry = favouritable
			? `<button type="button" data-menu="favorite">
				<i class="fas fa-star"></i> ${isFavourite ? "Unfavorite" : "Favorite"}</button>`
			: "";

		// Ammo, aid and junk carry a count; a unique weapon or suit of armour
		// does not, so the entry only appears where it means something.
		const stackable = typeof item.system?.quantity === "number";
		const quantityEntry = stackable
			? `<button type="button" data-menu="quantity">
				<i class="fas fa-layer-group"></i> Quantity (${item.system.quantity})&hellip;</button>`
			: "";

		const menu = document.createElement("div");
		menu.className = "pip-context-menu";
		menu.innerHTML = `
			<div class="pip-menu-title">${item.name}</div>
			${quantityEntry}
			${favouriteEntry}
			<button type="button" data-menu="drop"><i class="fas fa-hand-holding"></i> Drop</button>
			<button type="button" data-menu="transfer"><i class="fas fa-people-arrows"></i> Transfer&hellip;</button>
			<button type="button" data-menu="delete"><i class="fas fa-trash"></i> Delete&hellip;</button>`;

		const content = this.element.querySelector(".pipboy-content");
		if (!content) return;
		content.appendChild(menu);
		// Place at the cursor, clamped to the pane's text column (same rules as
		// the edit fly-out).
		const cRect = content.getBoundingClientRect();
		const mRect = menu.getBoundingClientRect();
		const pane = row.closest(".pip-pane") ?? content;
		const pRect = pane.getBoundingClientRect();
		const minLeft = (pRect.left - cRect.left) + 2;
		const maxRight = (pRect.left - cRect.left) + pane.clientWidth - 2;
		let left = event.clientX - cRect.left;
		left = Math.max(minLeft, Math.min(left, maxRight - mRect.width));
		let top = event.clientY - cRect.top + 2;
		if (top + mRect.height > cRect.height - 6) top = Math.max(6, top - mRect.height - 4);
		menu.style.left = `${left}px`;
		menu.style.top = `${top}px`;

		const onDocDown = (ev) => {
			if (!menu.contains(ev.target)) this.#closeEditFlyout();
		};
		document.addEventListener("pointerdown", onDocDown, true);
		this.#editFlyoutCleanup = () => {
			document.removeEventListener("pointerdown", onDocDown, true);
			menu.remove();
		};

		menu.addEventListener("contextmenu", (ev) => ev.preventDefault());
		menu.addEventListener("click", async (ev) => {
			ev.stopPropagation();
			const action = ev.target.closest("[data-menu]")?.dataset.menu;
			if (!action) return;
			this.#closeEditFlyout();
			// Another player may have deleted or handed it on while the menu was open.
			if (!this.actor.items.has(item.id)) return;
			PipBoyApp.playSound("select");
			if (action === "quantity") {
				// Hand off to the fly-out editor: it already clamps to the
				// screen, commits on Enter, and cancels on click-away.
				row.dataset.editItemId = item.id;
				row.dataset.editPath = "system.quantity";
				row.dataset.editLabel = "QUANTITY";
				row.dataset.editMin = "0";
				this.#openEditFlyout(row);
			} else if (action === "favorite") {
				await item.update({ "system.favorite": !item.system.favorite });
				this.render();
			} else if (action === "drop") await this.#dropItem(item);
			else if (action === "transfer") await this.#transferItem(item);
			else if (action === "delete") await this.#deleteItem(item);
		});
	}

	/** Is dropping to the canvas possible right now? */
	static get canUseItemPiles() {
		return game.modules.get("item-piles")?.active === true
			&& typeof game.itempiles?.API?.createItemPile === "function";
	}

	/** The single reusable actor that backs every dropped-item pile.
	 *
	 *  Item Piles would otherwise fall back to its default pile actor, which
	 *  the fallout system's integration declares as a `character` — a PC-typed
	 *  actor sitting at 0 HP in the actor directory. Instead we own one `npc`
	 *  actor with real health, reused by every pile (piles are unlinked tokens
	 *  of it, so dropping never creates another actor). GM-only.
	 */
	static async #ensurePileActor() {
		const existing = game.actors.find((a) => a.getFlag(MODULE_ID, "pileActor") === true);
		if (existing) return existing;
		if (!game.user.isGM) return null;
		return Actor.create({
			name: "Dropped Items",
			type: "npc",
			// Never leave a 0 HP actor lying around — it reads as a corpse in
			// the directory and in any HP-driven automation.
			system: { health: { value: 1, max: 1 } },
			ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
			flags: { [MODULE_ID]: { pileActor: true } },
		});
	}

	/** GM-side execution of a drop: create the pile, remove the item, announce
	 *  it. Players reach this through the module socket. */
	static async dropToGround({ actorUuid, itemId, sceneId, x, y }) {
		if (!game.user.isGM) return false;
		const doc = await fromUuid(actorUuid);
		const actor = doc?.actor ?? doc;
		const item = actor?.items.get(itemId);
		if (!actor || !item) return false;
		try {
			const pileActor = await PipBoyApp.#ensurePileActor();
			await game.itempiles.API.createItemPile({
				position: { x, y },
				sceneId,
				items: [item.toObject()],
				...(pileActor ? { actor: pileActor.uuid, createActor: false } : {}),
			});
			const qty = item.system?.quantity;
			const label = `<strong>${foundry.utils.escapeHTML(item.name)}</strong>`
				+ `${typeof qty === "number" && qty > 1 ? ` (×${qty})` : ""}`;
			await item.delete();
			await ChatMessage.create({
				speaker: ChatMessage.getSpeaker({ actor }),
				content: `<p><strong>${actor.name}</strong> drops ${label} on the ground.</p>`,
			});
			return true;
		} catch (error) {
			console.error(`${MODULE_ID} | could not create an item pile`, error);
			ui.notifications?.error(`Could not drop ${item.name} on the ground — see the console.`);
			return false;
		}
	}

	/** Drop: put the item on the ground at the character's token as an item
	 *  pile, so it can be picked back up. Without a token on the scene (or
	 *  without Item Piles) the item stays in the inventory, merely unequipped —
	 *  dropping should never destroy something. */
	async #dropItem(item) {
		const scene = canvas?.scene;
		const token = scene ? this.#findMyToken(scene) : null;

		if (token && PipBoyApp.canUseItemPiles) {
			const pos = token.movement?.destination ?? token;
			const payload = {
				actorUuid: this.actor.uuid,
				itemId: item.id,
				sceneId: scene.id,
				x: pos.x ?? token.x,
				y: pos.y ?? token.y,
			};
			if (game.user.isGM) {
				if (await PipBoyApp.dropToGround(payload)) return;
			} else if (game.users.activeGM) {
				// Players can't create tokens or actors; the GM's client does it.
				game.socket.emit(`module.${MODULE_ID}`, {
					action: "dropItem", ...payload, userId: game.user.id,
				});
				ui.notifications?.info(`Dropping ${item.name}…`);
				return;
			} else {
				ui.notifications?.warn("A GM must be online to drop items on the ground.");
			}
		}

		// Fallback: keep the item, just take it off.
		const qty = item.system?.quantity;
		const label = `<strong>${foundry.utils.escapeHTML(item.name)}</strong>`
			+ `${typeof qty === "number" && qty > 1 ? ` (×${qty})` : ""}`;
		if (item.system?.equipped === true) {
			await item.update({ "system.equipped": false });
		}
		const why = !token
			? "no token on this scene"
			: (PipBoyApp.canUseItemPiles ? "the drop could not be completed" : "Item Piles isn't available");
		ui.notifications?.info(
			`${item.name} was unequipped rather than dropped on the ground (${why}).`);
		await ChatMessage.create({
			speaker: ChatMessage.getSpeaker({ actor: this.actor }),
			content: `<p><strong>${this.actor.name}</strong> sets aside ${label}.</p>`,
		});
	}

	/** Delete: silent removal, guarded by a confirmation dialog. */
	async #deleteItem(item) {
		const confirmed = await foundry.applications.api.DialogV2.confirm({
			window: { title: "Delete Item" },
			content: `<p>Delete <strong>${item.name}</strong> from ${this.actor.name}? This cannot be undone.</p>`,
			rejectClose: false,
		});
		if (confirmed) await item.delete();
	}

	/** Transfer: move the item to another player character. Falls back to a
	 *  GM-executed socket request when the user can't modify the target. */
	async #transferItem(item) {
		const targets = game.actors.filter((a) =>
			a.type === "character" && a.id !== this.actor.id && a.hasPlayerOwner);
		if (!targets.length) {
			ui.notifications?.warn("No other player characters to transfer to.");
			return;
		}
		const options = targets
			.map((a) => `<option value="${a.id}">${foundry.utils.escapeHTML(a.name)}</option>`)
			.join("");
		const targetId = await foundry.applications.api.DialogV2.prompt({
			window: { title: `Transfer ${item.name}` },
			content: `<div class="form-group"><label>Transfer to</label>
				<select name="target">${options}</select></div>`,
			ok: {
				label: "Transfer",
				callback: (ev, button) => button.form.elements.target.value,
			},
			rejectClose: false,
		});
		const target = targetId ? game.actors.get(targetId) : null;
		if (!target) return;

		if (target.isOwner) {
			await target.createEmbeddedDocuments("Item", [item.toObject()]);
			await ChatMessage.create({
				speaker: ChatMessage.getSpeaker({ actor: this.actor }),
				content: `<p><strong>${this.actor.name}</strong> gives <strong>${item.name}</strong> to <strong>${target.name}</strong>.</p>`,
			});
			await item.delete();
		} else {
			// Players can't create items on actors they don't own; ask the
			// active GM's client to perform the move.
			if (!game.users.activeGM) {
				ui.notifications?.warn("A GM must be online to transfer items to another player.");
				return;
			}
			game.socket.emit(`module.${MODULE_ID}`, {
				action: "transferItem",
				sourceActorId: this.actor.id,
				targetActorId: target.id,
				itemId: item.id,
				userId: game.user.id,
			});
			ui.notifications?.info(`Transfer of ${item.name} sent to the GM.`);
		}
	}

	#applyActiveTab(root) {
		if (!root) return;
		for (const el of root.querySelectorAll("[data-tab-content]")) {
			el.classList.toggle("active", el.dataset.tabContent === this.#activeTab);
		}
		for (const el of root.querySelectorAll("[data-tab]")) {
			el.classList.toggle("active", el.dataset.tab === this.#activeTab);
		}

		// Restore the active pane's remembered scroll position.
		const activePane = root.querySelector(
			`.pip-pane[data-tab-content="${this.#activeTab}"]`,
		);
		if (activePane && this.#scroll[this.#activeTab] != null) {
			activePane.scrollTop = this.#scroll[this.#activeTab];
		}

		// The map image can only be measured once its pane is visible.
		if (this.#activeTab === "map") this.#layoutMap();
		this.#attachMapControls();
		this.#casing?.showTab(this.#activeTab);

		// Re-populate the lower readout (it is rebuilt on every render).
		this.#renderInfo();
	}

	#currentZoom(vp) {
		return this.#mapView.zoom ?? (parseFloat(vp.dataset.zoom) || 1.5);
	}

	/** Position the map canvas (scene + tagged tiles): centre on the token,
	 *  then apply pan + zoom. */
	#layoutMap() {
		const vp = this.element?.querySelector(".pip-map-viewport");
		const cv = vp?.querySelector(".pip-map-canvas");
		if (!vp || !cv) return;
		// Tile-only maps have no scene image to measure.
		const img = cv.querySelector(".pip-map-scene");

		const apply = () => {
			const vw = vp.clientWidth;
			const vh = vp.clientHeight;
			if (!vw || !vh) return;
			if (img && !img.naturalWidth) return;
			const zoom = this.#currentZoom(vp);
			const fx = parseFloat(vp.dataset.fx) || 0.5;
			const fy = parseFloat(vp.dataset.fy) || 0.5;
			const dispW = vw * zoom;
			const aspect = img
				? img.naturalHeight / img.naturalWidth
				: (parseFloat(vp.dataset.aspect) || 1);
			const dispH = dispW * aspect;
			cv.style.width = `${dispW}px`;
			cv.style.height = `${dispH}px`;
			cv.style.left = `${vw / 2 - fx * dispW + this.#mapView.panX}px`;
			cv.style.top = `${vh / 2 - fy * dispH + this.#mapView.panY}px`;

			// Keep the token marker on the token as the view pans/zooms.
			const marker = vp.querySelector(".pip-map-marker");
			if (marker) {
				marker.style.left = `${vw / 2 + this.#mapView.panX}px`;
				marker.style.top = `${vh / 2 + this.#mapView.panY}px`;
			}
		};

		if (!img || (img.complete && img.naturalWidth)) apply();
		else img.addEventListener("load", apply, { once: true });
	}

	/** Wheel-zoom and drag-pan on the map viewport. */
	#attachMapControls() {
		const vp = this.element?.querySelector(".pip-map-viewport");
		if (!vp) return;

		vp.addEventListener("wheel", (event) => {
			event.preventDefault();
			const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
			this.#setZoom(this.#currentZoom(vp) * factor);
		}, { passive: false });

		let dragging = false;
		let lastX = 0;
		let lastY = 0;
		vp.addEventListener("pointerdown", (event) => {
			dragging = true;
			lastX = event.clientX;
			lastY = event.clientY;
			vp.setPointerCapture(event.pointerId);
			vp.classList.add("dragging");
		});
		vp.addEventListener("pointermove", (event) => {
			if (!dragging) return;
			this.#mapView.panX += event.clientX - lastX;
			this.#mapView.panY += event.clientY - lastY;
			lastX = event.clientX;
			lastY = event.clientY;
			this.#layoutMap();
		});
		const end = (event) => {
			dragging = false;
			vp.classList.remove("dragging");
			try { vp.releasePointerCapture(event.pointerId); } catch (_e) { /* ignore */ }
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);
	}

	#setZoom(zoom) {
		this.#mapView.zoom = Math.clamp(zoom, 1, 8);
		this.#layoutMap();
	}

	/* -------------------------------------------- */
	/*  Actions                                      */
	/* -------------------------------------------- */

	/** POWER lamp on the casing: toggle a 10 bright / 20 dim Pip-Boy light on
	 *  this actor's token, restoring the token's previous light when switched
	 *  off. Colour follows the "Pip-Boy Light Colour" client setting. */
	static async #onToggleLight() {
		const scene = canvas?.scene;
		const token = scene ? this.#findMyToken(scene) : null;
		if (!token) {
			ui.notifications?.warn("Your token is not on the active scene, so the Pip-Boy light has nothing to shine from.");
			return;
		}
		if (token.getFlag(MODULE_ID, "lightOn") === true) {
			PipBoyApp.playSound("lightOff");
			// Restore whatever light the token had before we lit it.
			const prev = token.getFlag(MODULE_ID, "prevLight") ?? {};
			const { ForcedDeletion } = foundry.data.operators;
			await token.update({
				light: prev,
				[`flags.${MODULE_ID}.lightOn`]: new ForcedDeletion(),
				[`flags.${MODULE_ID}.prevLight`]: new ForcedDeletion(),
			});
		} else {
			PipBoyApp.playSound("lightOn");
			const useScreen = game.settings.get(MODULE_ID, "lightColor") === "screen";
			const frame = game.settings.get(MODULE_ID, "frameColor");
			const color = useScreen ? (TINT_COLORS[frame] ?? FALLOUT_GREEN) : FALLOUT_GREEN;
			const bright = Number(game.settings.get(MODULE_ID, "lightBright")) || 10;
			const dim = Number(game.settings.get(MODULE_ID, "lightDim")) || 20;
			await token.update({
				[`flags.${MODULE_ID}.prevLight`]: token.light?.toObject() ?? {},
				[`flags.${MODULE_ID}.lightOn`]: true,
				light: { bright, dim, angle: 360, color, alpha: 0.35 },
			});
		}
	}

	static #onTuneStation(event, target) {
		const id = target.dataset.playlistId;
		const turningOff = PipBoyRadio.playing && PipBoyRadio.station === id;
		PipBoyApp.playSound(turningOff ? "radioOff" : "radioOn");
		PipBoyRadio.tune(id);
	}

	static #onNextTrack() {
		PipBoyRadio.next();
	}

	static #onStopRadio() {
		PipBoyApp.playSound("radioOff");
		PipBoyRadio.stop();
	}

	/** LEVEL UP on the STATUS tab: open the advancement wizard over the screen.
	 *  Nothing is written to the actor until the player confirms. */
	static async #onLevelUp(event) {
		event.stopPropagation();
		// Already running: leave it alone rather than throwing away choices.
		if (this.#levelUpWizard?.rendered) return;
		// A wizard that has already run holds the last level's choices and its
		// eligible-perk list, both of which are now stale — so every level-up
		// gets a fresh one.
		this.#levelUpWizard?.close();
		this.#levelUpWizard = new PipBoyLevelUp(this);
		PipBoyApp.playSound("select");
		await this.#levelUpWizard.open();
	}

	/** Write arbitrary details into the casing's lower readout. Used by the
	 *  level-up wizard for compendium perks, which aren't the actor's items and
	 *  so can't go through `#renderInfo`. */
	showReadout({ title = "", img = "", html = "" } = {}) {
		const panel = this.element?.querySelector(".pipboy-lower");
		if (!panel) return;
		// Leaving #infoItemId set would let the next item re-render clobber this.
		this.#infoItemId = null;
		panel.dataset.empty = "false";
		panel.querySelector(".pip-info-title").textContent = title;
		const imgEl = panel.querySelector(".pip-info-img");
		if (img) {
			imgEl.src = img;
			imgEl.hidden = false;
		}
		else {
			imgEl.hidden = true;
			imgEl.removeAttribute("src");
		}
		panel.querySelector(".pip-info-body").innerHTML = html;
	}

	/** Dial wheel on the casing: open the settings sheet on this module's tab. */
	static async #onOpenSettings() {
		const sheet = game.settings.sheet;
		await sheet.render({ force: true });
		// SettingsConfig is a CategoryBrowser whose sidebar tabs (group
		// "categories") are keyed by package namespace; fall back to clicking the
		// sidebar entry if the tab API doesn't take.
		try {
			sheet.changeTab(MODULE_ID, "categories");
		} catch (_e) {
			sheet.element
				?.querySelector(`[data-tab="${MODULE_ID}"], [data-category="${MODULE_ID}"]`)
				?.click();
		}
	}

	static #onSwitchTab(event, target) {
		this.selectTab(target.dataset.tab);
	}

	/** The tab showing on the screen. */
	get activeTab() {
		return this.#activeTab;
	}

	/** Show a tab, as clicking it does. The Lonestar Edition's lever uses this. */
	selectTab(tab) {
		if (!tab || tab === this.#activeTab) return;
		PipBoyApp.playSound("tab");
		this.#activeTab = tab;
		this.#applyActiveTab(this.element);
		// Clear the lower readout when moving to a different tab.
		this.#infoItemId = null;
		this.#renderInfo();
		// Tokens moved while another tab was up: draw the MAP as it stands now.
		if (tab === "map" && this.#mapStale) this.render();
	}

	static #onToggleMapMode(event, target) {
		const mode = target.dataset.mode;
		if (!mode || mode === this.#mapMode) return;
		this.#mapMode = mode;
		this.#mapView = { zoom: null, panX: 0, panY: 0 };
		this.render();
	}

	static #onZoomMap(event, target) {
		const vp = this.element?.querySelector(".pip-map-viewport");
		if (!vp) return;
		PipBoyApp.playSound("zoom");
		const dir = Number(target.dataset.dir) || 0;
		this.#setZoom(this.#currentZoom(vp) * (dir > 0 ? 1.25 : 1 / 1.25));
	}

	static #onRecenterMap() {
		this.#mapView = { zoom: null, panX: 0, panY: 0 };
		this.#layoutMap();
	}

	/** POWER button on a power-armor frame: toggle `powered` on the frame and
	 *  every piece attached to it — mirroring the system sheet's behaviour, so
	 *  resistances and outfitted locations recalculate the same way. */
	static async #onTogglePaPower(event, target) {
		event.stopPropagation();
		const frame = this.actor.items.get(target.dataset.itemId);
		if (!frame || frame.system?.powerArmor?.isFrame !== true) return;
		const newValue = !frame.system.powerArmor.powered;
		const updateData = [{ _id: frame.id, "system.powerArmor.powered": newValue }];
		for (const attachment of this.actor.items.filter((i) => i.type === "apparel"
			&& i.system?.powerArmor?.frameId === frame.id)) {
			updateData.push({ _id: attachment.id, "system.powerArmor.powered": newValue });
		}
		await Item.updateDocuments(updateData, { parent: this.actor });
	}

	/** +/- on a power-armor piece: adjust the apparel item's own health. */
	static async #onAdjustPaHealth(event, target) {
		event.stopPropagation();
		const item = this.actor.items.get(target.dataset.itemId);
		if (!item || item.system?.apparelType !== "powerArmor") return;
		const delta = Number(target.dataset.delta) || 0;
		const max = item.system.health?.max ?? 0;
		const next = Math.clamp((item.system.health?.value ?? 0) + delta, 0, max);
		await item.update({ "system.health.value": next });
	}

	static async #onAdjustHp(event, target) {
		event.stopPropagation();
		const delta = Number(target.dataset.delta) || 0;
		const health = this.actor.system.health ?? {};
		const max = health.max ?? 0;
		const next = Math.clamp((health.value ?? 0) + delta, 0, max);
		if (next !== health.value) await this.actor.update({ "system.health.value": next });
	}

	/** Cycle a limb injury slot 0 → 1 → 2 → 0 and recompute the limb status. */
	static async #onCycleInjury(event, target) {
		event.stopPropagation();
		const limb = target.dataset.limb;
		const index = Number(target.dataset.index);
		const bp = this.actor.system.body_parts?.[limb];
		if (!bp || !Array.isArray(bp.injuries)) return;

		const injuries = [...bp.injuries];
		injuries[index] = ((injuries[index] ?? 0) + 1) % 3;
		const status = PipBoyApp.#bodyPartStatus(injuries);

		await this.actor.update({
			[`system.body_parts.${limb}.injuries`]: injuries,
			[`system.body_parts.${limb}.status`]: status,
		});
	}

	/** Matches FalloutPcSheet#_getBodyPartStatus: max slot → healthy/wounded/crippled. */
	static #bodyPartStatus(injuries) {
		const max = Math.max(0, ...injuries);
		if (max === 2) return "crippled";
		if (max === 1) return "wounded";
		return "healthy";
	}

	#getItem(target) {
		const id = target.closest("[data-item-id]")?.dataset.itemId;
		return id ? this.actor.items.get(id) : null;
	}

	static #onOpenItem(event, target) {
		this.#getItem(target)?.sheet?.render(true);
	}

	static #onShowInfo(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item) return;
		this.#infoItemId = item.id;
		this.#renderInfo();
	}

	/** The rank stepper in a skill's expanded strip. Deliberately uncapped: the
	 *  system enforces no maximum on a skill, and the level-up cap is a rule
	 *  about advancement, not about what a rank is allowed to be. */
	static async #onAdjustSkill(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item) return;
		const current = Number(item.system?.value) || 0;
		const value = Math.max(0, current + (Number(target.dataset.delta) || 0));
		if (value === current) return;
		PipBoyApp.playSound("select");
		await item.update({ "system.value": value });
	}

	static #onRollSkill(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item) return;
		// Rolling a skill also shows its description in the lower readout.
		this.#infoItemId = item.id;
		this.#renderInfo();
		rollSkill(this.actor, item, target.dataset.attr);
	}

	/** Populate the lower readout with the selected item/skill's description. */
	async #renderInfo() {
		// The readout is being redrawn, so its scroll is the player's again.
		this.#infoScrollFrozen = false;
		const panel = this.element?.querySelector(".pipboy-lower");
		if (!panel) return;
		const titleEl = panel.querySelector(".pip-info-title");
		const imgEl = panel.querySelector(".pip-info-img");
		const bodyEl = panel.querySelector(".pip-info-body");

		// Always clear first, so switching selection/tab blanks the readout before
		// the new details appear.
		panel.dataset.empty = "true";
		titleEl.textContent = "";
		imgEl.hidden = true;
		imgEl.removeAttribute("src");

		const item = this.#infoItemId ? this.actor.items.get(this.#infoItemId) : null;
		if (!item) {
			bodyEl.innerHTML = "Select an item to view details.";
			return;
		}

		bodyEl.innerHTML = "";
		panel.dataset.empty = "false";
		titleEl.textContent = item.name;
		imgEl.src = item.img;
		imgEl.hidden = false;
		const raw = item.system?.description ?? item.system?.effect ?? "";
		const html = await foundry.applications.ux.TextEditor.enrichHTML(raw, {
			secrets: item.isOwner,
		});
		// A newer selection may have happened during enrichment — don't clobber it.
		if (this.#infoItemId !== item.id) return;
		bodyEl.innerHTML = html || "<em>No description.</em>";
		// Same item as before the re-render: back to where the player was reading.
		if (this.#infoScroll.id === item.id) bodyEl.scrollTop = this.#infoScroll.top;
	}

	static async #onAttackWeapon(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item) return;
		// Attacking is a major action. If none is left and the player declines
		// to buy one, warn but don't block — the GM has the final say.
		if (!await this.spendAction("major")) {
			ui.notifications?.warn(`${this.actor.name} has no major action left this round.`);
		}
		// Aim benefits this attack and its damage, then is spent.
		const aiming = this.isAiming;
		await rollWeaponAttack(this.actor, item, { aiming });
		if (aiming) {
			const actions = this.#prepareActions(this.actor);
			if (actions) await this.#setActions({ ...actions, aiming: false });
		}
		this.render();
	}

	/** Star button on a FAVORITES row: drop it from the favourites list. */
	static async #onToggleFavorite(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item) return;
		await item.update({ "system.favorite": !item.system.favorite });
		this.render();
	}

	/** Add an item from the system's compendiums, using the system's own type
	 *  menu and item selector — the same flow as the character sheet. */
	static #onAddFromCompendium(event) {
		event.stopPropagation();
		const menu = fallout?.apps?.ItemTypeMenu;
		if (!menu) {
			ui.notifications?.warn("The fallout system's compendium browser is unavailable.");
			return;
		}
		new menu(this.actor).render(true);
	}

	/** Click an action pip: spend it, or buy another when it's already spent. */
	static async #onToggleAction(event, target) {
		event.stopPropagation();
		const kind = target.dataset.kind;
		if (kind !== "major" && kind !== "minor") return;
		const actions = this.#prepareActions(this.actor);
		if (!actions) return;
		if (actions[kind] > 0) await this.#setActions({ ...actions, [kind]: actions[kind] - 1 });
		else await this.#buyAction(kind);
		this.render();
	}

	/** Restore both actions (new turn, or fixing a misclick). */
	static async #onResetActions(event) {
		event.stopPropagation();
		await this.#setActions({ major: 1, minor: 1, aiming: false });
		this.render();
	}

	/** AIM: a minor action that benefits the next attack. Clicking again
	 *  cancels it without refunding the action. */
	static async #onToggleAim(event) {
		event.stopPropagation();
		const actions = this.#prepareActions(this.actor);
		if (!actions) return;
		if (actions.aiming) {
			await this.#setActions({ ...actions, aiming: false });
		} else {
			// Aiming costs the minor action (bought with AP if none is left).
			if (!await this.spendAction("minor")) return;
			const after = this.#prepareActions(this.actor);
			await this.#setActions({ ...after, aiming: true });
		}
		this.render();
	}

	static async #onDamageWeapon(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (item) await rollWeaponDamage(this.actor, item);
	}

	static async #onUseConsumable(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item || typeof this.actor.consumeItem !== "function") return;
		await this.actor.consumeItem(item);
		this.render();
	}

	static async #onRollItem(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item) return;
		// Weapons roll an attack; everything else posts to chat.
		if (item.type === "weapon") await rollWeaponAttack(this.actor, item);
		else if (typeof item.sendToChat === "function") await item.sendToChat();
		else item.sheet?.render(true);
	}

	static async #onToggleEquip(event, target) {
		event.stopPropagation();
		const item = this.#getItem(target);
		if (!item || typeof item.system?.equipped !== "boolean") return;
		await item.update({ "system.equipped": !item.system.equipped });
	}
}
