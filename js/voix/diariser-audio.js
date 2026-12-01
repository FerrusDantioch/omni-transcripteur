// ==========================================================
// Reconnaissance des intervenants sur un audio complet (côté page).
// L'audio est envoyé au Web Worker fenêtre par fenêtre (10 s) pour
// économiser la mémoire du téléphone. En mode « approfondi » (par défaut
// sur ordinateur), les fenêtres avancent par pas de 5 s et se recouvrent
// pour ne jamais couper une réplique à la frontière d'un bloc.
// ==========================================================

import { extraireMono } from "../audio/decoder-audio.js";
import { estSilencieux } from "../audio/decoupage.js";
import { fusionnerChronologie } from "./chronologie.js";

const DUREE_FENETRE = 10; // secondes (taille d'entrée du modèle pyannote)

/**
 * @param {AudioBuffer|import("../capture/piste-audio.js").PisteAudio} audio audio décodé à 16 kHz
 * @param {object} options
 * @param {import("../transcription/client-moteur.js").MoteurTranscription} options.moteur
 * @param {number|null} options.nombreVoix 2 à 8, ou null = automatique
 * @param {"standard"|"approfondie"} [options.modeAnalyse="approfondie"]
 * @param {Array<{nom:string, empreinte:number[]|Float32Array}>} [options.profils=[]]
 * @param {(numero:number, total:number) => void} options.surAvancement
 * @param {() => boolean} options.doitArreter
 * @param {(echantillons:Float32Array) => Float32Array} [options.pretraiter]
 * @returns {Promise<{tours: Array<{debut:number, fin:number, intervenant:number}>, noms: string[]|null}|null>}
 *          null si l'utilisateur a arrêté
 */
export async function diariserAudio(
  audio,
  { moteur, nombreVoix, modeAnalyse = "approfondie", profils = [], surAvancement, doitArreter, pretraiter = null }
) {
  await moteur.demander("preparerVoix");

  const pas = modeAnalyse === "approfondie" ? 5 : 10;
  const debuts = [];
  for (let d = 0; d < audio.duration - 0.5; d += pas) {
    debuts.push(d);
    if (d + DUREE_FENETRE >= audio.duration) break;
  }
  if (debuts.length === 0 && audio.duration >= 0.5) debuts.push(0);

  const elements = [];
  surAvancement(0, debuts.length);

  for (let f = 0; f < debuts.length; f++) {
    if (doitArreter()) return null;
    const debut = debuts[f];
    let echantillons = extraireMono(audio, debut, Math.min(audio.duration, debut + DUREE_FENETRE));
    // Fenêtre trop courte (< 0,5 s) ou silencieuse : rien à analyser
    if (echantillons.length >= 8000 && !estSilencieux(echantillons)) {
      if (pretraiter) echantillons = pretraiter(echantillons);
      const reponse = await moteur.demander(
        "analyserVoix",
        { audio: echantillons, decalage: debut, fenetre: f },
        [echantillons.buffer]
      );
      elements.push(...reponse.elements);
    }
    surAvancement(f + 1, debuts.length);
  }

  // Regroupement des voix (dans le worker, pour ne pas figer l'écran)
  const profilsSerialises = (profils || []).map((p) => ({
    nom: p.nom,
    empreinte: Array.from(p.empreinte),
  }));
  const { etiquettes, noms } = await moteur.demander("regrouperVoix", {
    elements: elements.map((e) => ({
      empreinte: e.empreinte,
      duree: e.duree,
      confiance: e.confiance,
      fenetre: e.fenetre,
    })),
    nombreVoix,
    profils: profilsSerialises,
  });

  const tours = fusionnerChronologie(elements, etiquettes);
  return { tours, noms };
}
