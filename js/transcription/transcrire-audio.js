// ==========================================================
// Transcription d'un audio complet, morceau par morceau.
// ==========================================================

import { extraireMono } from "../audio/decoder-audio.js";
import { decouperEnMorceaux, decouperSelonTours, estSilencieux } from "../audio/decoupage.js";
import { pretraiterAudio, attenuerEchoCroise } from "../audio/pretraitement.js";
import { placerSegments } from "./assemblage.js";

// Courte pause entre deux morceaux : laisse le téléphone « respirer »
// (affichage, autres applications). Négligeable face aux ~28 s d'un morceau.
const PAUSE_ENTRE_MORCEAUX = 300; // millisecondes

/**
 * @param {AudioBuffer|import("../capture/piste-audio.js").PisteAudio} audio audio décodé à 16 kHz
 * @param {object} options
 * @param {import("./client-moteur.js").MoteurTranscription} options.moteur
 * @param {string} options.langue
 * @param {Array<{debut:number, fin:number, intervenant:number}>|null} [options.tours=null]
 * @param {string} [options.lexique=""] mots-clés / noms propres pour guider Whisper
 * @param {boolean} [options.decodageSoigne=false]
 * @param {boolean} [options.pretraiter=true]
 * @param {import("../capture/piste-audio.js").PisteAudio|AudioBuffer|null} [options.audioReferenceEcho=null]
 * @param {(segments:Array, numero:number, total:number, resteEstime:number|null) => void} options.surAvancement
 * @param {() => boolean} options.doitArreter renvoie vrai si l'utilisateur a demandé l'arrêt
 * @param {{morceau:number, segments:Array}} [options.reprise] reprendre un travail commencé
 * @param {(segments:Array, morceauSuivant:number) => Promise<void>} [options.surMorceauFini]
 * @returns {Promise<{segments:Array, interrompue:boolean}>}
 */
export async function transcrireAudio(
  audio,
  {
    moteur,
    langue,
    tours = null,
    lexique = "",
    decodageSoigne = false,
    pretraiter = true,
    audioReferenceEcho = null,
    surAvancement,
    doitArreter,
    reprise,
    surMorceauFini,
  }
) {
  const morceaux = (tours && decouperSelonTours(tours, audio.duration, audio)) || decouperEnMorceaux(audio);
  const segments = [...(reprise?.segments ?? [])];
  const depart = Math.min(reprise?.morceau ?? 0, morceaux.length);
  let tempsCalcul = 0;   // temps passé à calculer (ms)
  let audioTraite = 0;   // durée d'audio déjà calculée (s)

  surAvancement(segments, depart, morceaux.length, null);

  for (let i = depart; i < morceaux.length; i++) {
    if (doitArreter()) return { segments, interrompue: true };

    const morceau = morceaux[i];
    let echantillons = extraireMono(audio, morceau.debutLecture, morceau.fin);

    if (audioReferenceEcho) {
      const ref = extraireMono(audioReferenceEcho, morceau.debutLecture, morceau.fin);
      echantillons = attenuerEchoCroise(echantillons, ref);
    }

    if (!estSilencieux(echantillons)) {
      const audioPret = pretraiter ? pretraiterAudio(echantillons) : echantillons;
      const prompt = construirePrompt(lexique, segments.at(-1), morceau);
      const top = performance.now();
      const { segments: bruts } = await moteur.transcrire(audioPret, langue, { prompt, decodageSoigne });
      tempsCalcul += performance.now() - top;
      audioTraite += morceau.fin - morceau.debutLecture;
      segments.push(...placerSegments(bruts, morceau, segments.at(-1)));
    }

    // Estimation du temps restant d'après la vitesse observée
    const audioRestant = Math.max(0, audio.duration - morceau.fin);
    const resteEstime = audioTraite > 0 ? (tempsCalcul / 1000 / audioTraite) * audioRestant : null;
    surAvancement(segments, i + 1, morceaux.length, resteEstime);
    await surMorceauFini?.(segments, i + 1);
    if (i < morceaux.length - 1) await new Promise((r) => setTimeout(r, PAUSE_ENTRE_MORCEAUX));
  }

  return { segments, interrompue: false };
}

function construirePrompt(lexique, dernierSegment, morceau) {
  const parties = [];
  const lexiquePropre = (lexique || "").replace(/\s+/g, " ").trim();
  if (lexiquePropre) parties.push(lexiquePropre);

  // Continuité : on rappelle la fin de la réplique précédente si elle date de moins de 4 s
  if (dernierSegment && morceau.debut - dernierSegment.fin <= 4 && dernierSegment.texte) {
    const extrait = dernierSegment.texte.trim().slice(-80);
    if (extrait) parties.push(extrait);
  }
  return parties.join(" — ");
}
