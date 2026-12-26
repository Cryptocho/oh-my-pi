import { animate } from "motion/mini";
import { useAnimate } from "motion/react-mini";
import { type RefObject, useLayoutEffect, useRef } from "react";

const ease = [0.2, 0.8, 0.2, 1] as const;
const reduced = "(prefers-reduced-motion: reduce)";

function enabled() {
	return !document.hidden && !window.matchMedia(reduced).matches;
}

export function useMotionEnvironment() {
	useLayoutEffect(() => {
		const media = window.matchMedia(reduced);
		function sync() {
			document.documentElement.classList.toggle("desk-hidden", document.hidden);
			if (enabled()) return;
			// CSS handles its own transitions and busy indicators. Settle finite Motion
			// animations immediately, rather than replaying them on return to the app.
			for (const animation of document.getAnimations()) {
				if (animation.constructor === Animation && animation.effect?.getTiming().iterations === 1)
					animation.finish();
			}
		}
		sync();
		document.addEventListener("visibilitychange", sync);
		media.addEventListener("change", sync);
		return () => {
			document.removeEventListener("visibilitychange", sync);
			media.removeEventListener("change", sync);
		};
	}, []);
}

/** Only the containing surface enters, never individual rows of text or code. */
export function useReveal<T extends HTMLElement>(key: string | boolean | null = true, from = "0 6px") {
	const [scope, play] = useAnimate<T>();
	useLayoutEffect(() => {
		if (key === null || !enabled() || !scope.current?.getClientRects().length) return;
		play(scope.current, { opacity: [0.48, 1], translate: [from, "none"] }, { ease, duration: 0.17 });
	}, [key, from, scope, play]);
	return scope;
}

/** Compare the two controls in their final scroll position; move only the ink. */
export function useIndicator<T extends HTMLElement>(key: string | null, selector: string, vertical = false) {
	const previous = useRef<Element | null>(null);
	const [scope, play] = useAnimate<T>();
	useLayoutEffect(() => {
		const mark = scope.current?.querySelector(selector);
		const current = mark?.parentElement;
		const old = previous.current;
		previous.current = current ?? null;
		if (!mark || !current || current === old || !enabled() || !current.offsetWidth) return;
		const end = current.getBoundingClientRect();
		const start = old?.getBoundingClientRect();
		const offset = start?.width ? (vertical ? start.top - end.top : start.left - end.left) : 0;
		const scale = start?.width ? start.width / end.width : 0.6;
		const transform = vertical ? `translateY(${offset}px)` : `translateX(${offset}px) scaleX(${scale})`;
		play(mark, { transform: [transform, "none"], opacity: [0.45, 1] }, { ease, duration: 0.2 });
	}, [key, selector, vertical, scope, play]);
	return scope;
}

/** Commit the new width once. Animating width would rewrap and remeasure the thread every frame. */
export function useSidebarMotion(collapsed: boolean) {
	const [scope, play] = useAnimate<HTMLDivElement>();
	const previous = useRef(collapsed);
	useLayoutEffect(() => {
		if (previous.current === collapsed) return;
		previous.current = collapsed;
		if (!enabled()) return;
		play(".desk-main", { translate: [collapsed ? "32px 0" : "-32px 0", "none"] }, { duration: 0.2, ease });
		play(
			".desk-sidebar",
			{ opacity: [0.6, 1], translate: [collapsed ? "6px 0" : "-18px 0", "none"] },
			{ duration: 0.2, ease },
		);
	}, [collapsed, play]);
	return scope;
}

/** The actual prompt path arms this once. Loading a session or hiding chat for a file never does. */
export function useFirstSend(
	box: RefObject<HTMLDivElement | null>,
	start: boolean,
	hidden: boolean,
	hasMessages: boolean,
) {
	const send = useRef<{ origin?: DOMRect } | null>(null);
	useLayoutEffect(() => {
		const root = box.current;
		const chat = root?.closest(".desk-main")?.querySelector(".desk-chat-view");
		return () => {
			send.current = null;
			for (const node of [root, chat]) {
				for (const animation of node?.getAnimations() ?? []) {
					if (animation.constructor === Animation) animation.finish();
				}
			}
		};
	}, [box, hidden]);
	useLayoutEffect(() => {
		const pending = send.current;
		const root = box.current;
		if (!root || !pending) return;
		if (hidden || !enabled() || (start && !pending.origin)) {
			send.current = null;
			return;
		}
		if (start) return;
		if (pending.origin) {
			const end = root.querySelector(".composer-frame")!.getBoundingClientRect();
			const x = pending.origin.left - end.left;
			const y = pending.origin.top - end.top;
			animate(root, { translate: [`${x}px ${y}px`, "none"] }, { duration: 0.38, ease: [0.23, 0.83, 0.17, 1] });
			const work = root.querySelector(".composer-work");
			if (work) animate(work, { opacity: [0.2, 1] }, { duration: 0.18, delay: 0.13, ease });
			pending.origin = undefined;
		}
		if (hasMessages) {
			const view = root.closest(".desk-main")?.querySelector(".desk-chat-view");
			if (view)
				animate(view, { opacity: [0.15, 1], translate: ["0 10px", "none"] }, { duration: 0.22, delay: 0.06, ease });
			send.current = null;
		}
	}, [box, start, hidden, hasMessages]);
	return {
		arm() {
			const frame = box.current?.querySelector(".composer-frame");
			if (start && enabled() && frame?.getClientRects().length)
				send.current = { origin: frame.getBoundingClientRect() };
		},
		cancel() {
			send.current = null;
		},
	};
}

/** A textarea cannot style a range. Mirror its line breaks briefly without changing the selection. */
export function revealInsertion(input: HTMLTextAreaElement | null, text: string, caret: number, location: string) {
	requestAnimationFrame(() => {
		if (!input?.isConnected || input.value !== text || !input.offsetWidth) return;
		input.focus();
		input.setSelectionRange(caret, caret);
		if (!enabled()) return;
		const start = text.lastIndexOf(location, caret - location.length);
		if (start < 0) return;
		const layer = document.createElement("div");
		layer.className = "composer-insert-mark";
		layer.setAttribute("aria-hidden", "true");
		layer.style.cssText = `top:${input.offsetTop}px;left:${input.offsetLeft}px;width:${input.clientWidth}px;height:${input.clientHeight}px`;
		const mark = document.createElement("mark");
		mark.textContent = location;
		layer.append(text.slice(0, start), mark, text.slice(start + location.length));
		input.after(layer);
		layer.scrollTop = input.scrollTop;
		const clear = () => {
			layer.remove();
			input.removeEventListener("input", clear);
			input.removeEventListener("scroll", clear);
			input.removeEventListener("blur", clear);
		};
		input.addEventListener("input", clear);
		input.addEventListener("scroll", clear);
		input.addEventListener("blur", clear);
		animate(layer, { opacity: [1, 1, 0] }, { duration: 0.56, ease: "easeOut" }).finished.then(clear);
	});
}
