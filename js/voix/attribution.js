// ==========================================================
// Attribution d'un intervenant à chaque passage de texte.
// On compare les heures du texte (données par Whisper) avec la
// chronologie des voix : le texte va à la voix qui parle le plus
// longtemps pendant ce passage.
// Les segments de Whisper sont d'abord découpés en phrases, puis
// coupés sur une ponctuation interne (virgule, point-virgule…) si
// un changement net de voix se produit au milieu d'une longue phrase.
// ==========================================================

import { decouperEnPhrases } from "../transcription/assemblage.js";

const SEPARATEUR_INTERNE = /[,;:]\s+|\s+[—–-]\s+/g;

/**
 * @param {Array<{debut:number, fin:number, texte:string}>} segments texte horodaté
 * @param {Array<{debut:number, fin:number, intervenant:number}>} tours chronologie des voix
 * @param {string[]|null} [nomsInitiaux=null] noms associés aux indices des tours (ex. profils vocaux)
 * @returns {{segments: Array, nombre: number, noms: string[]}}
 */
export function attribuerIntervenants(segments, tours, nomsInitiaux = null) {
  const valides = tours.filter((t) => t.intervenant >= 0);
  if (valides.length === 0) return { segments, nombre: 0, noms: [] };

  const phrases = decouperEnPhrases(segments);
  const decoupes = phrases.flatMap((s) => decouperSurChangementVoix(s, valides));
  const attribues = decoupes.map((s) => ({ ...s, ...analyserVoixSegment(s, valides) }));

  // Renumérote dans l'ordre d'apparition dans le texte (1er qui parle = indice 0)
  const correspondance = new Map();
  const noms = [];
  let compteurGenerique = 1;

  for (const s of attribues) {
    const ancien = s.intervenant;
    if (!correspondance.has(ancien)) {
      correspondance.set(ancien, correspondance.size);
      const nomInitial = nomsInitiaux?.[ancien];
      if (nomInitial && !/^Intervenant \d+$/.test(nomInitial)) {
        noms.push(nomInitial);
      } else {
        while (noms.includes(`Intervenant ${compteurGenerique}`)) compteurGenerique++;
        noms.push(`Intervenant ${compteurGenerique}`);
        compteurGenerique++;
      }
    }
    s.intervenant = correspondance.get(ancien);
  }
  for (const s of attribues) {
    if (s.voixSecondaire !== undefined) {
      if (correspondance.has(s.voixSecondaire)) s.voixSecondaire = correspondance.get(s.voixSecondaire);
      else delete s.voixSecondaire;
    }
  }
  return { segments: attribues, nombre: correspondance.size, noms };
}

// Si une phrase couvre deux voix distinctes (>= 0,4 s chacune), tente de couper
// sur une virgule ou un tiret proche du moment où l'orateur change.
function decouperSurChangementVoix(segment, tours) {
  const duree = segment.fin - segment.debut;
  if (duree < 1.2 || segment.texte.length < 12) return [segment];

  // Recense les chevauchements avec chaque voix dans l'intervalle du segment
  const bouts = [];
  for (const t of tours) {
    const d = Math.max(segment.debut, t.debut);
    const f = Math.min(segment.fin, t.fin);
    if (f - d >= 0.4) bouts.push({ debut: d, fin: f, intervenant: t.intervenant });
  }
  if (bouts.length < 2) return [segment];
  bouts.sort((a, b) => a.debut - b.debut);

  // Trouve la première transition nette entre deux voix différentes
  let transition = null;
  for (let i = 1; i < bouts.length; i++) {
    if (bouts[i].intervenant !== bouts[i - 1].intervenant) {
      transition = (bouts[i - 1].fin + bouts[i].debut) / 2;
      break;
    }
  }
  if (transition === null) return [segment];

  const ratioTransition = (transition - segment.debut) / duree;
  if (ratioTransition <= 0.12 || ratioTransition >= 0.88) return [segment];

  // Cherche une ponctuation interne proche de ce ratio
  const matches = [...segment.texte.matchAll(SEPARATEUR_INTERNE)];
  if (matches.length === 0) return [segment];

  let meilleureCoupure = -1;
  let meilleurEcart = 0.25; // tolérance ±25 %
  const len = segment.texte.length;

  for (const m of matches) {
    const pos = m.index + m[0].length;
    const gauche = segment.texte.slice(0, pos).trim();
    const droite = segment.texte.slice(pos).trim();
    if (gauche.length < 3 || droite.length < 3) continue;
    const ecart = Math.abs(pos / len - ratioTransition);
    if (ecart < meilleurEcart) {
      meilleurEcart = ecart;
      meilleureCoupure = pos;
    }
  }

  if (meilleureCoupure === -1) return [segment];

  const partie1 = segment.texte.slice(0, meilleureCoupure).trim();
  const partie2 = segment.texte.slice(meilleureCoupure).trim();
  const instantCoupure = segment.debut + (duree * partie1.length) / Math.max(1, partie1.length + partie2.length);

  return [
    { debut: segment.debut, fin: instantCoupure, texte: partie1 },
    { debut: instantCoupure, fin: segment.fin, texte: partie2 },
  ];
}

// Voix qui parle le plus longtemps entre s.debut et s.fin
// (signale aussi un éventuel chevauchement si une 2e voix parle >= 0,4 s et >= 30 % du temps)
function analyserVoixSegment(s, tours) {
  const durees = new Map();
  for (const t of tours) {
    const commun = Math.min(s.fin, t.fin) - Math.max(s.debut, t.debut);
    if (commun > 0) durees.set(t.intervenant, (durees.get(t.intervenant) || 0) + commun);
  }
  if (durees.size > 0) {
    const triees = [...durees.entries()].sort((a, b) => b[1] - a[1]);
    const [principal, dureePrincipale] = triees[0];
    const secondaire = triees[1];
    if (secondaire && secondaire[1] >= 0.4 && secondaire[1] >= 0.3 * dureePrincipale) {
      return { intervenant: principal, chevauchement: true, voixSecondaire: secondaire[0] };
    }
    return { intervenant: principal };
  }
  let plusProche = tours[0];
  let ecartMin = Infinity;
  for (const t of tours) {
    const ecart = Math.max(t.debut - s.fin, s.debut - t.fin, 0);
    if (ecart < ecartMin) {
      ecartMin = ecart;
      plusProche = t;
    }
  }
  return { intervenant: plusProche.intervenant };
}
