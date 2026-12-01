// ==========================================================
// Fusion de la chronologie des voix sur fenêtres glissantes.
//
// Quand l'analyse des voix utilise des fenêtres de 10 s qui se
// chevauchent (pas de 5 s), chaque trame de 17 ms est vue par deux
// fenêtres successives. Ce module :
//   1. pondère chaque fenêtre avec une enveloppe plus douce aux bords
//      (où pyannote a moins de contexte) ;
//   2. moyenne les probabilités de chaque intervenant trame par trame ;
//   3. extrait des tours de parole nets par seuils à hystérésis ;
//   4. fusionne les micro-coupures et écarte les bruits isolés.
// ==========================================================

const PAS_TRAME_DEFAUT = 270;
const CHAMP_TRAME_DEFAUT = 991;
const FREQUENCE_DEFAUT = 16000;

// Hystérésis : démarrage à 0,48, maintien jusqu'à 0,32 (évite le hachage)
const SEUIL_HAUT = 0.48;
const SEUIL_BAS = 0.32;
const ECART_FUSION_S = 0.35;
const DUREE_TOUR_MIN_S = 0.15;
// Pente d'atténuation sur ~1 s (60 trames) aux extrémités d'une fenêtre de 10 s
const TRAMES_BORD = 60;

/**
 * Reconstruit la chronologie complète des tours de parole à partir
 * des éléments analysés et des étiquettes attribuées par le regroupement.
 * @param {Array<{
 *   segments: Array<{debut:number, fin:number}>,
 *   probsActives?: Uint8Array,
 *   debutFenetre?: number,
 *   nbTrames?: number,
 *   fenetre?: number,
 * }>} elements
 * @param {number[]} etiquettes
 * @param {object} [options]
 * @returns {Array<{debut:number, fin:number, intervenant:number}>}
 */
export function fusionnerChronologie(
  elements,
  etiquettes,
  {
    pasTrame = PAS_TRAME_DEFAUT,
    champTrame = CHAMP_TRAME_DEFAUT,
    frequence = FREQUENCE_DEFAUT,
  } = {}
) {
  if (elements.length === 0) return [];

  // Repli si les probabilités par trame ne sont pas fournies
  const aDesProbs = elements.every(
    (e) => e.probsActives && typeof e.debutFenetre === "number" && typeof e.nbTrames === "number"
  );
  if (!aDesProbs) {
    const tours = [];
    elements.forEach((e, i) => {
      if (etiquettes[i] < 0) return;
      for (const s of e.segments || []) tours.push({ ...s, intervenant: etiquettes[i] });
    });
    return tours.sort((a, b) => a.debut - b.debut);
  }

  let maxEtiquette = -1;
  for (const g of etiquettes) if (g > maxEtiquette) maxEtiquette = g;
  const nbVoix = maxEtiquette + 1;
  if (nbVoix <= 0) return [];

  const pasSec = pasTrame / frequence;
  const decalageCentre = (champTrame - pasTrame) / 2 / frequence;

  let totalTrames = 0;
  for (let i = 0; i < elements.length; i++) {
    if (etiquettes[i] < 0) continue;
    const t0 = Math.round(elements[i].debutFenetre / pasSec);
    totalTrames = Math.max(totalTrames, t0 + elements[i].nbTrames);
  }
  if (totalTrames === 0) return [];

  const sommesProbs = Array.from({ length: nbVoix }, () => new Float32Array(totalTrames));
  const sommesPoids = new Float32Array(totalTrames);
  const fenetresComptees = new Set();

  for (let i = 0; i < elements.length; i++) {
    const g = etiquettes[i];
    if (g < 0) continue;
    const e = elements[i];
    const t0 = Math.round(e.debutFenetre / pasSec);
    const cleFenetre = e.fenetre ?? e.debutFenetre;
    const compterPoids = !fenetresComptees.has(cleFenetre);
    if (compterPoids) fenetresComptees.add(cleFenetre);

    const n = e.nbTrames;
    const bord = n >= 150 ? TRAMES_BORD : 0;

    for (let t = 0; t < n; t++) {
      let w = 1;
      if (bord > 0) {
        if (t < bord) w = 0.25 + (0.75 * t) / bord;
        else if (n - 1 - t < bord) w = 0.25 + (0.75 * (n - 1 - t)) / bord;
      }
      const tg = t0 + t;
      sommesProbs[g][tg] += (e.probsActives[t] / 255) * w;
      if (compterPoids) sommesPoids[tg] += w;
    }
  }

  const trameEnSec = (tg) => tg * pasSec + decalageCentre;
  const tours = [];

  for (let g = 0; g < nbVoix; g++) {
    const pVoix = sommesProbs[g];
    const bruts = [];
    let actif = false;
    let debutTrame = -1;

    for (let tg = 0; tg <= totalTrames; tg++) {
      const p =
        tg < totalTrames && sommesPoids[tg] > 0
          ? Math.min(1, pVoix[tg] / sommesPoids[tg])
          : 0;

      if (!actif && p >= SEUIL_HAUT) {
        actif = true;
        debutTrame = tg;
      } else if (actif && p < SEUIL_BAS) {
        actif = false;
        const seg = { debut: trameEnSec(debutTrame), fin: trameEnSec(tg), intervenant: g };
        const precedent = bruts.at(-1);
        if (precedent && seg.debut - precedent.fin < ECART_FUSION_S) precedent.fin = seg.fin;
        else bruts.push(seg);
      }
    }

    for (const seg of bruts) {
      if (seg.fin - seg.debut >= DUREE_TOUR_MIN_S) tours.push(seg);
    }
  }

  return tours.sort((a, b) => a.debut - b.debut);
}
