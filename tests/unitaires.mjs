/* Omni-Transcripteur — © 2026 Ferrus Dantioch
   Licence : Creative Commons BY-NC-ND 4.0 (texte complet dans le fichier LICENSE)
   https://creativecommons.org/licenses/by-nc-nd/4.0/ */

/* ============================================================
   Tests unitaires rapides d'Omni-Transcripteur (sans navigateur
   et sans internet).

   Ils vérifient la logique interne : découpage de l'audio dans
   les silences, assemblage du texte, suppression des boucles,
   reconnaissance/regroupement des voix, pistes JDR, formatage,
   gestion des erreurs et cohérence du service worker.

   Lancer :  node --test tests/unitaires.mjs
   (ou simplement : node tests/unitaires.mjs)
   ============================================================ */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { QUALITES, compressionPourQualite } from "../js/config.js";
import { formaterHorodatage, formaterDuree, formaterTaille, nomDeFichier } from "../js/outils/format.js";
import { codeErreur } from "../js/transcription/erreurs.js";
import {
  placerSegments,
  decouperEnPhrases,
  regrouperEnPhrases,
  retirerBoucles,
  estSortieSuspecte,
} from "../js/transcription/assemblage.js";
import { decouperEnMorceaux, decouperSelonTours, volumeMoyen, estSilencieux } from "../js/audio/decoupage.js";
import {
  filtrerPasseHaut,
  normaliserVolume,
  pretraiterAudio,
  attenuerEchoCroise,
} from "../js/audio/pretraitement.js";
import { regrouperEmpreintes, regrouperAvecProfils } from "../js/voix/regroupement.js";
import { fusionnerChronologie } from "../js/voix/chronologie.js";
import { attribuerIntervenants } from "../js/voix/attribution.js";
import { PisteAudio } from "../js/capture/piste-audio.js";
import { nettoyerNomPiste } from "../js/capture/transcrire-multipiste.js";
import {
  fusionnerIntervenants,
  compterOccurrences,
  remplacerDansPhrases,
  normaliserTranscriptionImportee,
  analyserCorrections,
  appliquerCorrectionsAuto,
  selectionnerPassagesVoix,
} from "../js/outils/edition-texte.js";
import { fusionnerEmpreintes } from "../js/stockage/profils-voix.js";
import { extensionPourMime } from "../js/audio/enregistreur.js";
import { normaliserTable } from "../js/stockage/tables.js";
import {
  formaterTempsSousTitre,
  preparerSousTitres,
  enSrt,
  enVtt,
  enMarkdown,
  enTexteBrut,
} from "../js/outils/export-texte.js";

const RACINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ------------------------------------------------------------
// 1. Outils de mise en forme
// ------------------------------------------------------------
describe("Mise en forme (js/outils/format.js)", () => {
  it("formate les horodatages en mm:ss puis h:mm:ss", () => {
    assert.equal(formaterHorodatage(0), "00:00");
    assert.equal(formaterHorodatage(75.9), "01:15");
    assert.equal(formaterHorodatage(3725), "1:02:05");
    assert.equal(formaterHorodatage(-5), "00:00");
  });

  it("formate les durées de façon lisible", () => {
    assert.equal(formaterDuree(20), "20 s");
    assert.equal(formaterDuree(95), "1 min 35 s");
    assert.equal(formaterDuree(3660), "1 h 01 min");
  });

  it("formate les tailles en Mo", () => {
    assert.match(formaterTaille(5_200_000), /5[,.]2\s*Mo/);
    assert.match(formaterTaille(41_234_567), /41\s*Mo/);
  });

  it("nettoie les noms de fichiers", () => {
    assert.equal(nomDeFichier("Partie: 12/10 <JDR>?", "txt"), "Partie- 12-10 -JDR-.txt");
    assert.equal(nomDeFichier("   ", "txt"), "transcription.txt");
  });
});

// ------------------------------------------------------------
// 2. Classement des erreurs
// ------------------------------------------------------------
describe("Classement des erreurs (js/transcription/erreurs.js)", () => {
  it("classe les erreurs réseau, micro, fichier et mémoire", () => {
    assert.equal(codeErreur(new DOMException("Pause", "AbortError")), "pause");
    assert.equal(codeErreur({ name: "ErreurHorsLigne" }), "hors-ligne");
    assert.equal(codeErreur({ name: "ErreurConnexion" }), "connexion");
    assert.equal(codeErreur({ name: "QuotaExceededError" }), "espace");
    assert.equal(codeErreur({ name: "NotAllowedError" }), "micro-refuse");
    assert.equal(codeErreur({ name: "NotFoundError" }), "micro-absent");
    assert.equal(codeErreur({ name: "NotReadableError" }), "micro-occupe");
    assert.equal(codeErreur({ name: "EncodingError" }), "fichier-illisible");
    assert.equal(codeErreur(new RangeError("allocation failed")), "memoire");
    assert.equal(codeErreur(new TypeError("Failed to fetch")), "connexion");
    assert.equal(codeErreur(new Error("Autre erreur")), "inconnue");
  });
});

// ------------------------------------------------------------
// 3. Découpage audio dans les silences
// ------------------------------------------------------------
describe("Découpage audio (js/audio/decoupage.js)", () => {
  function creerFauxAudio(dureeSec, silenceDe, silenceA) {
    const sampleRate = 16000;
    const length = Math.round(dureeSec * sampleRate);
    const donnees = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const dansSilence = silenceDe !== undefined && t >= silenceDe && t <= silenceA;
      donnees[i] = dansSilence ? 0.0001 : 0.4 * Math.sin(i * 0.1);
    }
    return {
      sampleRate,
      length,
      duration: dureeSec,
      numberOfChannels: 1,
      getChannelData: () => donnees,
    };
  }

  it("détecte le silence et le son normal", () => {
    assert.equal(estSilencieux(new Float32Array(1600)), true);
    const bruit = new Float32Array(1600).fill(0.3);
    assert.equal(estSilencieux(bruit), false);
    assert.ok(volumeMoyen(bruit) > 0.25);
  });

  it("garde un audio court en un seul morceau", () => {
    const morceaux = decouperEnMorceaux(creerFauxAudio(15));
    assert.equal(morceaux.length, 1);
    assert.deepEqual(morceaux[0], { debut: 0, fin: 15, debutLecture: 0 });
  });

  it("coupe un audio long dans la zone de silence entre 20 s et 28 s avec 1 s de chevauchement", () => {
    const morceaux = decouperEnMorceaux(creerFauxAudio(45, 23, 24));
    assert.equal(morceaux.length, 2);
    assert.ok(morceaux[0].fin >= 23 && morceaux[0].fin <= 24, `coupure attendue entre 23 et 24 s, obtenu ${morceaux[0].fin}`);
    assert.equal(morceaux[1].debut, morceaux[0].fin);
    assert.equal(morceaux[1].debutLecture, morceaux[0].fin - 1);
    assert.equal(morceaux[1].fin, 45);
  });

  it("découpe un audio selon les tours de parole en séparant les changements de voix", () => {
    const tours = [
      { debut: 0.5, fin: 7.0, intervenant: 0 },
      { debut: 7.6, fin: 15.0, intervenant: 1 },
      { debut: 25.0, fin: 56.0, intervenant: 0 }, // très long tour > 26 s : sous-découpé
    ];
    const morceaux = decouperSelonTours(tours, 60);
    assert.ok(morceaux.length >= 4, `attendu >= 4 morceaux, obtenu ${morceaux.length}`);
    assert.ok(morceaux[0].fin < 7.6, "le premier bloc ne mord pas sur le second intervenant");
    assert.ok(morceaux[1].debut >= 7.1, "le second bloc démarre autour du changement de voix");
    for (const m of morceaux) {
      assert.ok(m.fin - m.debutLecture <= 27, `morceau trop long : ${m.fin - m.debutLecture}`);
    }
  });
});

describe("Prétraitement audio (js/audio/pretraitement.js)", () => {
  it("supprime un décalage grave continu avec le filtre passe-haut", () => {
    const n = 3200;
    const brut = new Float32Array(n).fill(0.5); // composante continue (0 Hz)
    const filtre = filtrerPasseHaut(brut, 16000, 80);
    assert.ok(Math.abs(filtre[n - 1]) < 0.05, `résidu trop fort : ${filtre[n - 1]}`);
  });

  it("remonte une voix faible sans saturer les pics ni amplifier le silence pur", () => {
    const silence = new Float32Array(3200);
    assert.equal(volumeMoyen(normaliserVolume(silence)), 0);

    const voixFaible = new Float32Array(3200);
    for (let i = 0; i < 3200; i++) voixFaible[i] = 0.01 * Math.sin(i * 0.15);
    const norm = pretraiterAudio(voixFaible);
    assert.ok(volumeMoyen(norm) > volumeMoyen(voixFaible) * 3, "la voix faible doit être amplifiée");

    const fort = new Float32Array(3200);
    for (let i = 0; i < 3200; i++) fort[i] = 0.95 * Math.sin(i * 0.15);
    const limite = normaliserVolume(fort);
    let picMax = 0;
    for (const v of limite) picMax = Math.max(picMax, Math.abs(v));
    assert.ok(picMax < 0.99, `pic non contenu : ${picMax}`);
  });

  it("atténue la repisse du casque sur la piste micro sans couper la vraie parole", () => {
    const n = 1600; // 2 tranches de 50 ms
    const micro = new Float32Array(n);
    const autres = new Float32Array(n);
    for (let i = 0; i < 800; i++) {
      autres[i] = 0.25 * Math.sin(i * 0.1);
      micro[i] = 0.006 * Math.sin(i * 0.1); // faible résidu pendant que les autres parlent
    }
    for (let i = 800; i < 1600; i++) {
      autres[i] = 0.25 * Math.sin(i * 0.1);
      micro[i] = 0.15 * Math.sin(i * 0.2); // le joueur parle vraiment en même temps
    }
    const nettoye = attenuerEchoCroise(micro, autres);
    assert.ok(volumeMoyen(nettoye.subarray(0, 800)) < volumeMoyen(micro.subarray(0, 800)) * 0.35);
    assert.ok(volumeMoyen(nettoye.subarray(800, 1600)) > volumeMoyen(micro.subarray(800, 1600)) * 0.85);
  });
});

// ------------------------------------------------------------
// 4. Assemblage du texte, anti-boucles et découpage en phrases
// ------------------------------------------------------------
describe("Assemblage du texte (js/transcription/assemblage.js)", () => {
  it("supprime les boucles répétitives de Whisper", () => {
    assert.equal(retirerBoucles("bon, bon, bon, bon, bon"), "bon");
    assert.equal(retirerBoucles("et puis et puis et puis et puis voilà"), "et puis voilà");
    assert.equal(retirerBoucles("oui oui ça marche"), "oui oui ça marche");
    assert.equal(estSortieSuspecte("oui, oui, oui, oui, oui, oui", 4), true);
    assert.equal(estSortieSuspecte("Bonjour tout le monde, comment allez-vous ?", 4), false);
  });

  it("retire les phrases inventées, le chevauchement et les mots répétés à la jonction", () => {
    const morceau = { debut: 24, fin: 45, debutLecture: 23 };
    const precedent = { debut: 20, fin: 24, texte: "Bonjour tout le monde" };
    const bruts = [
      { debut: 0, fin: 0.9, texte: "le monde" }, // entièrement dans le chevauchement
      { debut: 0.5, fin: 3.0, texte: "le monde nous allons commencer." },
      { debut: 3.0, fin: 4.0, texte: "Sous-titrage Amara.org" }, // inventée
      { debut: 4.0, fin: 5.0, texte: "[Musique]" }, // inventée
      { debut: 5.0, fin: 5.5, texte: "Merci d'avoir regardé cette vidéo !" }, // inventée FR
      { debut: 5.5, fin: 7.0, texte: "C'est parti !" },
      { debut: 7.0, fin: 8.0, texte: "C'est parti !" }, // bégaiement identique
    ];
    const places = placerSegments(bruts, morceau, precedent);
    assert.equal(places.length, 2);
    assert.equal(places[0].texte, "nous allons commencer.");
    assert.equal(places[1].texte, "C'est parti !");
  });

  it("découpe un segment multi-phrases sans couper sur les abréviations ni les guillemets", () => {
    const phrases = decouperEnPhrases([
      {
        debut: 0,
        fin: 10,
        texte: "M. Dupont est arrivé. Il a dit « Bonjour ! » Ensuite le Dr. Martin a répondu.",
      },
    ]);
    assert.deepEqual(
      phrases.map((p) => p.texte),
      ["M. Dupont est arrivé.", "Il a dit « Bonjour ! »", "Ensuite le Dr. Martin a répondu."]
    );
    assert.equal(phrases[0].debut, 0);
    assert.ok(Math.abs(phrases.at(-1).fin - 10) < 1e-6);
  });

  it("recolle les bouts incomplets du même intervenant mais sépare deux intervenants différents", () => {
    const phrases = regrouperEnPhrases([
      { debut: 0, fin: 2, texte: "Je pense que", intervenant: 0 },
      { debut: 2, fin: 4, texte: "nous devons partir.", intervenant: 0 },
      { debut: 4, fin: 5, texte: "D'accord", intervenant: 1 },
      { debut: 5, fin: 6, texte: "Allons-y !", intervenant: 0 },
    ]);
    assert.equal(phrases.length, 3);
    assert.equal(phrases[0].texte, "Je pense que nous devons partir.");
    assert.equal(phrases[0].intervenant, 0);
    assert.equal(phrases[1].texte, "D'accord");
    assert.equal(phrases[1].intervenant, 1);
    assert.equal(phrases[2].texte, "Allons-y !");
    assert.equal(phrases[2].intervenant, 0);
  });
});

// ------------------------------------------------------------
// 5. Regroupement et attribution des intervenants
// ------------------------------------------------------------
describe("Reconnaissance des intervenants (js/voix/)", () => {
  function empreinte(axe, bruit = 0) {
    const v = new Float32Array(8);
    v[axe] = 1;
    v[(axe + 1) % 8] = bruit;
    return v;
  }

  it("regroupe correctement deux voix bien distinctes dans l'ordre d'apparition", () => {
    const elements = [
      { empreinte: empreinte(0, 0.02), duree: 3 },
      { empreinte: empreinte(4, 0.01), duree: 3 },
      { empreinte: empreinte(0, -0.02), duree: 2.5 },
      { empreinte: empreinte(4, -0.01), duree: 2.5 },
      { empreinte: empreinte(0, 0.01), duree: 0.6 }, // passage court rattaché ensuite
    ];
    const etiquettes = regrouperEmpreintes(elements, 2);
    assert.deepEqual(etiquettes, [0, 1, 0, 1, 0]);
  });

  it("attribue chaque phrase d'un segment mixte à la bonne voix", () => {
    const segments = [
      { debut: 0, fin: 6, texte: "Bonjour à tous. Salut tout le monde !" },
    ];
    const tours = [
      { debut: 0, fin: 2.8, intervenant: 5 },
      { debut: 2.9, fin: 6.0, intervenant: 2 },
    ];
    const { segments: attribues, nombre } = attribuerIntervenants(segments, tours);
    assert.equal(nombre, 2);
    assert.equal(attribues.length, 2);
    assert.equal(attribues[0].intervenant, 0);
    assert.equal(attribues[1].intervenant, 1);
  });

  it("évite la dérive des centres sur un grand groupe face à une nouvelle voix en mode automatique", () => {
    const elements = [];
    // 40 passages d'une voix A avec de légères variations (sans re-normalisation, le centre rétrécirait)
    for (let i = 0; i < 40; i++) {
      elements.push({ empreinte: empreinte(0, (i % 2 === 0 ? 1 : -1) * 0.15), duree: 3, fenetre: i });
    }
    // 4 passages d'une voix B distincte (axe 1, distance cosinus ≈ 1 > seuil 0,52)
    for (let i = 0; i < 4; i++) {
      elements.push({ empreinte: empreinte(1, 0.05), duree: 3, fenetre: 40 + i });
    }
    const etiquettes = regrouperEmpreintes(elements, null);
    assert.equal(new Set(etiquettes).size, 2);
    assert.equal(etiquettes[0], 0);
    assert.equal(etiquettes[40], 1);
  });

  it("impose deux numéros différents à deux voix entendues dans la même fenêtre", () => {
    const v0 = new Float32Array([1, 0, 0, 0]);
    const v1 = new Float32Array([0.65, 0.76, 0, 0]); // plus proche de v0 que v2, mais dans la même fenêtre
    const v2 = new Float32Array([0, 0.35, 0.94, 0]);
    const elements = [
      { empreinte: v0, duree: 3, fenetre: 0 },
      { empreinte: v2, duree: 3, fenetre: 1 },
      // Fenêtre 2 : v0 et v1 parlent en même temps
      { empreinte: v0, duree: 3, fenetre: 2 },
      { empreinte: v1, duree: 3, fenetre: 2 },
    ];
    const etiquettes = regrouperEmpreintes(elements, 2);
    assert.equal(etiquettes[2], 0);
    assert.equal(etiquettes[3], 1);
  });

  it("reconnaît les profils vocaux par leur nom et isole un invité inconnu", () => {
    const profils = [
      { nom: "Alice", empreinte: empreinte(0, 0) },
      { nom: "MJ", empreinte: empreinte(3, 0) },
    ];
    const elements = [
      { empreinte: empreinte(3, 0.03), duree: 3, fenetre: 0 }, // MJ parle en premier
      { empreinte: empreinte(0, 0.04), duree: 3, fenetre: 1 }, // Alice ensuite
      { empreinte: empreinte(6, 0.02), duree: 3, fenetre: 2 }, // invité inconnu
      { empreinte: empreinte(6, -0.02), duree: 2.5, fenetre: 3 },
    ];
    const { etiquettes, noms } = regrouperAvecProfils(elements, { nombreVoix: 3, profils });
    assert.deepEqual(etiquettes, [0, 1, 2, 2]);
    assert.deepEqual(noms, ["MJ", "Alice", "Intervenant 1"]);
  });

  it("écarte un profil vocal absent et retombe sur le mode automatique si aucun profil ne correspond", () => {
    const profils = [
      { nom: "Alice", empreinte: empreinte(0, 0) },
      { nom: "BobAbsent", empreinte: empreinte(2, 0) },
    ];
    // Cas A : Alice est présente + un inconnu, BobAbsent ne parle jamais
    const partiel = [
      { empreinte: empreinte(0, 0.02), duree: 3, fenetre: 0 },
      { empreinte: empreinte(5, 0.01), duree: 3, fenetre: 1 },
    ];
    const resA = regrouperAvecProfils(partiel, { nombreVoix: 2, profils });
    assert.deepEqual(resA.etiquettes, [0, 1]);
    assert.deepEqual(resA.noms, ["Alice", "Intervenant 1"]);

    // Cas B : aucun des deux profils ne correspond à l'audio -> repli non supervisé
    const autreReunion = [
      { empreinte: empreinte(4, 0.01), duree: 3, fenetre: 0 },
      { empreinte: empreinte(6, 0.01), duree: 3, fenetre: 1 },
    ];
    const resB = regrouperAvecProfils(autreReunion, { nombreVoix: 2, profils });
    assert.deepEqual(resB.etiquettes, [0, 1]);
    assert.equal(resB.noms, null);
  });

  it("lisse la chronologie sur deux fenêtres qui se chevauchent (0-10 s et 5-15 s)", () => {
    const nbTrames = 580; // ~10 s à 270 échantillons / trame
    const p0 = new Uint8Array(nbTrames);
    const p1 = new Uint8Array(nbTrames);
    // Voix 0 parle de ~4 s à ~8 s (trames 240..470 dans fenêtre 0, et 0..175 dans fenêtre 1)
    for (let t = 240; t < 470; t++) p0[t] = 240;
    for (let t = 0; t < 175; t++) p1[t] = 240;

    const elements = [
      { probsActives: p0, debutFenetre: 0, nbTrames, fenetre: 0, segments: [] },
      { probsActives: p1, debutFenetre: 5, nbTrames, fenetre: 1, segments: [] },
    ];
    const tours = fusionnerChronologie(elements, [0, 0]);
    assert.equal(tours.length, 1);
    assert.equal(tours[0].intervenant, 0);
    assert.ok(tours[0].debut >= 3.8 && tours[0].debut <= 4.3, `début inattendu : ${tours[0].debut}`);
    assert.ok(tours[0].fin >= 7.8 && tours[0].fin <= 8.3, `fin inattendue : ${tours[0].fin}`);
  });

  it("coupe sur une virgule lors d'un changement de voix et conserve les noms réels", () => {
    const segments = [
      { debut: 0, fin: 6, texte: "J'ouvre la porte prudemment, et moi je bande mon arc" },
    ];
    const tours = [
      { debut: 0, fin: 3.1, intervenant: 1 },
      { debut: 3.1, fin: 6.0, intervenant: 0 },
    ];
    const { segments: attribues, nombre, noms } = attribuerIntervenants(segments, tours, ["Alice", "Bob"]);
    assert.equal(nombre, 2);
    assert.equal(attribues.length, 2);
    assert.equal(attribues[0].texte, "J'ouvre la porte prudemment,");
    assert.equal(attribues[1].texte, "et moi je bande mon arc");
    assert.equal(attribues[0].intervenant, 0);
    assert.equal(attribues[1].intervenant, 1);
    assert.deepEqual(noms, ["Bob", "Alice"]);
  });

  it("signale les voix simultanées quand une seconde personne parle en même temps", () => {
    const segments = [
      { debut: 0, fin: 3.0, texte: "Oui mais attention au dragon !" },
      { debut: 3.2, fin: 5.0, texte: "Je lance mon sort !" },
    ];
    const tours = [
      { debut: 0, fin: 2.5, intervenant: 0 },
      { debut: 1.0, fin: 2.2, intervenant: 1 }, // 1,2 s >= 0,4 s et >= 30 % de 2,5 s
      { debut: 3.2, fin: 5.0, intervenant: 1 },
    ];
    const { segments: attribues } = attribuerIntervenants(segments, tours, ["Alice", "Bob"]);
    assert.equal(attribues[0].intervenant, 0);
    assert.equal(attribues[0].chevauchement, true);
    assert.equal(attribues[0].voixSecondaire, 1);
    assert.equal(attribues[1].intervenant, 1);
    assert.equal(attribues[1].chevauchement, undefined);
  });
});

// ------------------------------------------------------------
// 6. Piste audio de capture JDR
// ------------------------------------------------------------
describe("PisteAudio (js/capture/piste-audio.js)", () => {
  it("extrait correctement des échantillons à cheval sur plusieurs blocs de 5 s", () => {
    const b0 = new Int16Array(100).fill(16384); // 0.5
    const b1 = new Int16Array(100).fill(-16384); // -0.5
    const piste = new PisteAudio([b0, b1]);
    assert.equal(piste.length, 200);
    const extrait = piste.extraire(98, 102);
    assert.equal(extrait.length, 4);
    assert.equal(extrait[0], 0.5);
    assert.equal(extrait[1], 0.5);
    assert.equal(extrait[2], -0.5);
    assert.equal(extrait[3], -0.5);
  });

  it("nettoie les noms de pistes multipistes (Craig, OBS…)", () => {
    assert.equal(nettoyerNomPiste("1-alice_123456.flac", 0), "Alice");
    assert.equal(nettoyerNomPiste("02_maitre_du_jeu.ogg", 1), "Maitre du jeu");
    assert.equal(nettoyerNomPiste("1234.wav", 2), "Joueur 3");
  });
});

// ------------------------------------------------------------
// 7. Cohérence du service worker (mode hors ligne)
// ------------------------------------------------------------
describe("Service Worker (sw.js)", () => {
  it("liste tous les fichiers de l'application sans oubli ni lien cassé", () => {
    const contenu = fs.readFileSync(path.join(RACINE, "sw.js"), "utf8");
    const bloc = /FICHIERS_APPLICATION\s*=\s*\[([\s\S]*?)\]/.exec(contenu);
    assert.ok(bloc, "Tableau FICHIERS_APPLICATION introuvable dans sw.js");
    const listes = new Set([...bloc[1].matchAll(/"(\.\/[^"]+)"/g)].map((m) => m[1]));
    for (const fichier of listes) {
      if (fichier === "./") continue;
      assert.ok(fs.existsSync(path.join(RACINE, fichier)), `Fichier manquant cité dans sw.js : ${fichier}`);
    }

    const parcourir = (dossier) =>
      fs.readdirSync(path.join(RACINE, dossier), { withFileTypes: true }).flatMap((e) => {
        const rel = `${dossier}/${e.name}`;
        return e.isDirectory() ? parcourir(rel) : [`./${rel}`];
      });

    for (const dossier of ["css", "js", "icons", "assets"]) {
      for (const fichier of parcourir(dossier)) {
        assert.ok(listes.has(fichier), `Fichier oublié dans FICHIERS_APPLICATION de sw.js : ${fichier}`);
      }
    }

    const versionContenu = fs.readFileSync(path.join(RACINE, "js/version.js"), "utf8");
    assert.match(versionContenu, /self\.VERSION_APP\s*=\s*"\d+\.\d+\.\d+"/, "Numéro de version invalide dans js/version.js");
  });
});

// ------------------------------------------------------------
// 8. Édition de texte, fusion d'intervenants et import JSON
// ------------------------------------------------------------
describe("Édition et sauvegarde (js/outils/edition-texte.js)", () => {
  it("fusionne deux intervenants et décale correctement les numéros suivants", () => {
    const t = {
      intervenants: [{ nom: "Marie" }, { nom: "Bob" }, { nom: "Intervenant 3" }],
      phrases: [
        { debut: 0, fin: 2, texte: "Salut.", intervenant: 0 },
        { debut: 2, fin: 4, texte: "Bonjour !", intervenant: 1 },
        { debut: 4, fin: 6, texte: "C'est encore Marie.", intervenant: 2 },
      ],
    };
    const nouvelIndice = fusionnerIntervenants(t, 2, 0);
    assert.equal(nouvelIndice, 0);
    assert.deepEqual(t.intervenants, [{ nom: "Marie" }, { nom: "Bob" }]);
    assert.deepEqual(t.phrases.map((p) => p.intervenant), [0, 1, 0]);

    // Cas où la source est avant la cible : la cible recule de 1
    const t2 = {
      intervenants: [{ nom: "Doublon" }, { nom: "Alice" }, { nom: "Paul" }],
      phrases: [
        { debut: 0, fin: 1, texte: "A", intervenant: 0 },
        { debut: 1, fin: 2, texte: "B", intervenant: 1 },
        { debut: 2, fin: 3, texte: "C", intervenant: 2 },
      ],
    };
    assert.equal(fusionnerIntervenants(t2, 0, 2), 1);
    assert.deepEqual(t2.intervenants, [{ nom: "Alice" }, { nom: "Paul" }]);
    assert.deepEqual(t2.phrases.map((p) => p.intervenant), [1, 0, 1]);
  });

  it("compte et remplace toutes les occurrences en gérant casse et caractères spéciaux", () => {
    const phrases = [
      { texte: "Le goblain attaque le Goblain (niv. 2)." },
      { texte: "Rien ici." },
      { texte: "Un autre goblain ?" },
    ];
    assert.deepEqual(compterOccurrences(phrases, "goblain"), { occurrences: 3, phrasesTouchees: 2 });
    assert.deepEqual(compterOccurrences(phrases, "Goblain", { respecterCasse: true }), {
      occurrences: 1,
      phrasesTouchees: 1,
    });
    assert.deepEqual(compterOccurrences(phrases, "(niv. 2)"), { occurrences: 1, phrasesTouchees: 1 });

    const nb = remplacerDansPhrases(phrases, "goblain", "gobelin");
    assert.equal(nb, 3);
    assert.equal(phrases[0].texte, "Le gobelin attaque le gobelin (niv. 2).");
    assert.equal(phrases[2].texte, "Un autre gobelin ?");
  });

  it("valide et nettoie une transcription importée depuis JSON et rejette les données invalides", () => {
    assert.equal(normaliserTranscriptionImportee(null), null);
    assert.equal(normaliserTranscriptionImportee({ titre: "Vide", phrases: [] }), null);

    const propre = normaliserTranscriptionImportee({
      id: 99,
      titre: "  Partie JDR  ",
      creeLe: 1760000000000,
      duree: 120,
      source: "capture",
      langue: "fr",
      qualite: "precis",
      phrases: [{ debut: 1, fin: 4, texte: "  Bonjour ! ", intervenant: 0 }, { texte: "   " }],
      intervenants: [{ nom: "  Maître du jeu " }],
    });
    assert.equal(propre.id, undefined);
    assert.equal(propre.titre, "Partie JDR");
    assert.equal(propre.phrases.length, 1);
    assert.equal(propre.phrases[0].texte, "Bonjour !");
    assert.deepEqual(propre.intervenants, [{ nom: "Maître du jeu" }]);
  });

  it("analyse et applique les corrections automatiques en respectant les mots entiers", () => {
    const regles = analyserCorrections("des 20 -> d20\nDantioc => Dantioch\n\ninvalide\n");
    assert.deepEqual(regles, [
      { de: "des 20", vers: "d20" },
      { de: "Dantioc", vers: "Dantioch" },
    ]);
    const phrases = [
      { texte: "Lance un des 20 pour dantioc, pas pour Dantioch." },
      { texte: "Des 200 pièces d'or." }, // ne doit pas toucher « Des 200 »
    ];
    const nb = appliquerCorrectionsAuto(phrases, regles);
    assert.equal(nb, 2);
    assert.equal(phrases[0].texte, "Lance un d20 pour Dantioch, pas pour Dantioch.");
    assert.equal(phrases[1].texte, "Des 200 pièces d'or.");
  });

  it("choisit les meilleurs passages propres d'un intervenant et fusionne les empreintes sur la sphère unité", () => {
    const phrases = [
      { debut: 0, fin: 1.0, texte: "Oui.", intervenant: 0 },
      { debut: 2, fin: 7.0, texte: "Une longue phrase bien claire sans personne.", intervenant: 0 },
      { debut: 8, fin: 14.0, texte: "Passage avec bruit simultané.", intervenant: 0, chevauchement: true },
      { debut: 15, fin: 19.0, texte: "Autre phrase de l'intervenant.", intervenant: 0 },
    ];
    const choisis = selectionnerPassagesVoix(phrases, 0, { dureeCible: 10 });
    assert.deepEqual(choisis, [
      { debut: 2, fin: 7 },
      { debut: 15, fin: 19 },
      { debut: 0, fin: 1 },
    ].sort((a, b) => a.debut - b.debut));

    const e1 = new Float32Array([1, 0, 0, 0]);
    const e2 = new Float32Array([0, 1, 0, 0]);
    const fusion = fusionnerEmpreintes(e1, 9, e2, 3);
    const norme = Math.hypot(...fusion);
    assert.ok(Math.abs(norme - 1) < 1e-5, `norme attendue 1, obtenu ${norme}`);
    assert.ok(fusion[0] > fusion[1], "le profil plus long pèse davantage");
  });

  it("choisit la bonne extension de fichier pour un enregistrement micro", () => {
    assert.equal(extensionPourMime("audio/webm;codecs=opus"), "webm");
    assert.equal(extensionPourMime("audio/ogg;codecs=opus"), "ogg");
    assert.equal(extensionPourMime("audio/mp4"), "m4a");
    assert.equal(extensionPourMime("audio/wav"), "wav");
    assert.equal(extensionPourMime(""), "webm");
  });
});

// ------------------------------------------------------------
// 9. Exports sous-titres (.srt, .vtt), Markdown (.md) et texte (.txt)
// ------------------------------------------------------------
describe("Exports sous-titres et formats (js/outils/export-texte.js)", () => {
  const exemple = {
    titre: "Épisode 1",
    creeLe: 1760000000000,
    duree: 12.5,
    langue: "fr",
    qualite: "precis",
    intervenants: [{ nom: "Marie" }, { nom: "Paul" }],
    phrases: [
      { debut: 0, fin: 3.456, texte: "Bonjour à tous !", intervenant: 0 },
      {
        debut: 3.2, // léger chevauchement volontaire pour tester le recalage
        fin: 10.5,
        texte:
          "Voici une phrase volontairement très longue afin de vérifier que le découpage en sous-titres reste toujours lisible sur deux lignes de quarante-deux caractères au maximum.",
        intervenant: 1,
      },
    ],
  };

  it("formate les temps de sous-titres sans dépassement de millisecondes", () => {
    assert.equal(formaterTempsSousTitre(0, ","), "00:00:00,000");
    assert.equal(formaterTempsSousTitre(83.456, ","), "00:01:23,456");
    assert.equal(formaterTempsSousTitre(59.9999, "."), "00:01:00.000");
    assert.equal(formaterTempsSousTitre(3661.5, ","), "01:01:01,500");
  });

  it("découpe les longues phrases en sous-titres équilibrés sans chevauchement", () => {
    const cues = preparerSousTitres(exemple, { inclureIntervenants: true });
    assert.ok(cues.length >= 3, `Attendu au moins 3 sous-titres, obtenu ${cues.length}`);
    for (let i = 0; i < cues.length; i++) {
      const lignes = cues[i].texte.split("\n");
      assert.ok(lignes.length <= 2, `Trop de lignes : ${lignes.length}`);
      for (const l of lignes) assert.ok(l.length <= 42, `Ligne trop longue (${l.length}) : ${l}`);
      assert.ok(cues[i].fin > cues[i].debut);
      if (i > 0) assert.ok(cues[i].debut >= cues[i - 1].fin, "Deux sous-titres se chevauchent");
    }
  });

  it("génère des fichiers .srt et .vtt conformes avec option intervenants", () => {
    const srt = enSrt(exemple, { inclureIntervenants: true });
    assert.ok(srt.startsWith("1\n00:00:00,000 --> 00:00:03,456\nMarie : Bonjour à tous !"));

    const vttSansVoix = enVtt(exemple, { inclureIntervenants: false });
    assert.ok(vttSansVoix.startsWith("WEBVTT\n\n00:00:00.000 --> 00:00:03.456\nBonjour à tous !"));
    assert.ok(!vttSansVoix.includes("Marie :"));
  });

  it("génère du Markdown (.md) et du texte brut (.txt) avec ou sans horodatages", () => {
    const md = enMarkdown(exemple, { avecHorodatages: true });
    assert.ok(md.startsWith("# Épisode 1\n"));
    assert.ok(md.includes("**Marie** *(00:00)*"));
    assert.ok(md.includes("**Paul** *(00:03)*"));

    const txtSansHeure = enTexteBrut(exemple, { avecEntete: false, avecHorodatages: false });
    assert.ok(!txtSansHeure.includes("[00:00]"));
    assert.ok(txtSansHeure.startsWith("Marie : Bonjour à tous !"));
  });

  it("intègre les marqueurs Moment clé dans les exports .txt et .md sans modifier les exports sans marqueurs", () => {
    const avecMarqueurs = {
      ...exemple,
      marqueurs: [{ instant: 3.1, libelle: "Arrivée du dragon" }],
    };
    const md = enMarkdown(avecMarqueurs, { avecHorodatages: true });
    assert.ok(md.includes("## Moments clés"));
    assert.ok(md.includes("- **00:03** — Arrivée du dragon"));
    assert.ok(md.includes("> 📌 **00:03** — Arrivée du dragon"));

    const txt = enTexteBrut(avecMarqueurs, { avecEntete: false, avecHorodatages: true });
    assert.ok(txt.includes("[00:03] 📌 Arrivée du dragon"));
  });
});

// ------------------------------------------------------------
// 11. Préréglages de Tables / Campagnes (js/stockage/tables.js)
// ------------------------------------------------------------
describe("Tables / Campagnes (js/stockage/tables.js)", () => {
  it("valide et nettoie la fiche d'une table et conserve les marqueurs importés", () => {
    assert.equal(normaliserTable({ nom: "   " }), null);
    const table = normaliserTable({
      nom: "  Campagne du vendredi  ",
      lexique: "Thorin, Elara",
      correctionsAuto: "des 20 -> d20",
      nombreVoix: "5",
      nombreAutres: "4",
      profilsIds: [1, "invalide", 3],
    });
    assert.equal(table.nom, "Campagne du vendredi");
    assert.deepEqual(table.profilsIds, [1, 3]);
    assert.equal(table.nombreVoix, "5");

    const imp = normaliserTranscriptionImportee({
      titre: "Session",
      source: "multipiste",
      phrases: [{ debut: 0, fin: 2, texte: "Bonjour !" }],
      marqueurs: [{ instant: 12, libelle: " Combat " }],
    });
    assert.equal(imp.source, "multipiste");
    assert.deepEqual(imp.marqueurs, [{ instant: 12, libelle: "Combat" }]);
  });
});

// ------------------------------------------------------------
// 10. Qualités et compressions Whisper (js/config.js)
// ------------------------------------------------------------
describe("Qualités et compressions (js/config.js)", () => {
  it("choisit les bonnes compressions pour Précis + et Ultra (jamais fp32 pour Ultra)", () => {
    assert.deepEqual(compressionPourQualite(QUALITES.precisPlus, "wasm"), {
      model: "fp32",
      encoder_model: "fp32",
      decoder_model_merged: "q8",
    });
    assert.deepEqual(compressionPourQualite(QUALITES.ultra, "wasm"), {
      model: "q8",
      encoder_model: "q8",
      decoder_model_merged: "q8",
    });
    assert.deepEqual(compressionPourQualite(QUALITES.ultra, "webgpu"), {
      model: "fp16",
      encoder_model: "fp16",
      decoder_model_merged: "q4",
    });
  });
});
