// ==========================================================
// Lecteur léger d'extraits audio (réécoute d'une phrase sur place).
//
// Lit uniquement les quelques secondes demandées :
//   - depuis un AudioBuffer déjà en mémoire ;
//   - ou depuis les blocs de 5 s d'une capture JDR dans IndexedDB
//     (sans jamais décompresser toute la partie).
// ==========================================================

import { FREQUENCE_AUDIO } from "../config.js";
import { extraireMono } from "./decoder-audio.js";
import { lirePlageBlocs } from "../stockage/captures.js";

const ECHANTILLONS_PAR_BLOC = 5 * FREQUENCE_AUDIO;
const MARGE_S = 0.15;
const DUREE_MIN_S = 0.5;
const DUREE_MAX_S = 20;

/**
 * Extrait un court passage (Float32Array à 16 kHz) d'une capture JDR.
 * @param {number} captureId
 * @param {number} debut en secondes
 * @param {number} fin en secondes
 * @param {{piste?: "mix"|"micro"|"autres"}} [options]
 * @returns {Promise<Float32Array>}
 */
export async function extraireExtraitCapture(captureId, debut, fin, { piste = "mix" } = {}) {
  const d = Math.max(0, debut);
  const f = Math.max(d + 0.1, fin);
  const premier = Math.floor(d * FREQUENCE_AUDIO);
  const dernier = Math.ceil(f * FREQUENCE_AUDIO);
  const taille = Math.max(0, dernier - premier);
  if (taille === 0) return new Float32Array(0);

  const idxDebut = Math.floor(premier / ECHANTILLONS_PAR_BLOC);
  const idxFin = Math.floor(Math.max(premier, dernier - 1) / ECHANTILLONS_PAR_BLOC);

  const lire = async (nomPiste) => {
    const blocs = await lirePlageBlocs(captureId, nomPiste, idxDebut, idxFin);
    const out = new Float32Array(taille);
    for (const { index, donnees } of blocs) {
      const debutBloc = index * ECHANTILLONS_PAR_BLOC;
      const de = Math.max(premier, debutBloc);
      const a = Math.min(dernier, debutBloc + donnees.length);
      for (let i = de; i < a; i++) out[i - premier] = donnees[i - debutBloc] / 32768;
    }
    return out;
  };

  if (piste === "micro" || piste === "autres") return lire(piste);

  const [micro, autres] = await Promise.all([lire("micro"), lire("autres")]);
  const mix = new Float32Array(taille);
  for (let i = 0; i < taille; i++) mix[i] = Math.max(-1, Math.min(1, 0.7 * micro[i] + 0.7 * autres[i]));
  return mix;
}

export function creerLecteurPassage() {
  let contexte = null;
  let source = null;
  let rappelFin = null;

  function assurerContexte() {
    if (!contexte) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) throw new Error("Lecture audio indisponible dans ce navigateur.");
      contexte = new AudioCtx();
    }
    return contexte;
  }

  function arreter() {
    if (source) {
      const s = source;
      source = null;
      s.onended = null;
      try {
        s.stop();
      } catch {
        // Déjà arrêté
      }
      s.disconnect();
    }
    const fin = rappelFin;
    rappelFin = null;
    fin?.();
  }

  async function jouerEchantillons(echantillons, frequence, surFin) {
    arreter();
    if (!echantillons || echantillons.length === 0) {
      surFin?.();
      return;
    }
    const ctx = assurerContexte();
    if (ctx.state === "suspended") await ctx.resume();

    const tampon = ctx.createBuffer(1, echantillons.length, frequence);
    tampon.copyToChannel(echantillons, 0);

    const noeud = ctx.createBufferSource();
    noeud.buffer = tampon;
    noeud.connect(ctx.destination);
    source = noeud;
    rappelFin = surFin || null;

    noeud.onended = () => {
      if (source === noeud) {
        source = null;
        const fn = rappelFin;
        rappelFin = null;
        fn?.();
      }
    };
    noeud.start();
  }

  function bornerFenetre(debut, fin, dureeMax) {
    const d = Math.max(0, (debut || 0) - MARGE_S);
    const fBrut = Math.max(d + DUREE_MIN_S, (fin || d + 2) + MARGE_S);
    const f = Math.min(dureeMax ?? fBrut, Math.min(d + DUREE_MAX_S, fBrut));
    return [d, Math.max(d + 0.1, f)];
  }

  return {
    get enLecture() {
      return Boolean(source);
    },

    arreter,

    async lireDepuisBuffer(audioBuffer, debut, fin, surFin) {
      const [d, f] = bornerFenetre(debut, fin, audioBuffer.duration);
      const echantillons = extraireMono(audioBuffer, d, f);
      await jouerEchantillons(echantillons, audioBuffer.sampleRate || FREQUENCE_AUDIO, surFin);
    },

    async lireDepuisCapture(captureId, debut, fin, surFin) {
      const [d, f] = bornerFenetre(debut, fin);
      const echantillons = await extraireExtraitCapture(captureId, d, f, { piste: "mix" });
      await jouerEchantillons(echantillons, FREQUENCE_AUDIO, surFin);
    },
  };
}
