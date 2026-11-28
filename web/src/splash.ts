/** Le premier écran est rendu. Attendre la dernière barre du logo avant de le dévoiler. */
export async function hideSplash(): Promise<void> {
  const el = document.getElementById("splash");
  if (!el) return;
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const lastBar = el.querySelector(".sp-lines i:last-child");
    const entrance = lastBar?.getAnimations()[0];
    await entrance?.finished.catch(() => {});
    el.classList.add("out");
    const fade = el.getAnimations().find(animation => animation instanceof CSSTransition);
    await fade?.finished.catch(() => {});
  }
  el.remove();
}

// François SIROUX
