// ==========================================================
// Point d'entrée de l'application.
// Ce fichier relie les différentes parties entre elles :
// l'interface (les « cartes »), le moteur de transcription,
// le micro et l'historique.
// ==========================================================

import { enregistrerServiceWorker } from "./pwa/register-service-worker.js";
import { preparerBoutonInstallation } from "./pwa/install-button.js";
import { recupererFichierPartage } from "./pwa/partage.js";
import { QUALITES, LANGUES, FREQUENCE_AUDIO, nombreDeCoeurs } from "./config.js";
import { lireReglages, enregistrerReglages } from "./stockage/reglages.js";
import { listerTables, sauvegarderTable, supprimerTable } from "./stockage/tables.js";
import { ajouterTranscription, mettreAJourTranscription } from "./stockage/historique.js";
import { MoteurTranscription } from "./transcription/client-moteur.js";
import { transcrireAudio } from "./transcription/transcrire-audio.js";
import { regrouperEnPhrases } from "./transcription/assemblage.js";
import { codeErreur } from "./transcription/erreurs.js";
import { effacerTousLesTelechargements } from "./transcription/telechargement-reprise.js";
import { decoderAudio, extraireMono } from "./audio/decoder-audio.js";
import { creerLecteurPassage, extraireExtraitCapture } from "./audio/lecteur-passage.js";
import { pretraiterAudio } from "./audio/pretraitement.js";
import { Enregistreur, extensionPourMime } from "./audio/enregistreur.js";
import { garderEcranAllume, laisserEcranSEteindre } from "./outils/anti-veille.js";
import {
  analyserCorrections,
  appliquerCorrectionsAuto,
  selectionnerPassagesVoix,
} from "./outils/edition-texte.js";
import { enregistrerOuEnrichirProfil } from "./stockage/profils-voix.js";
import { demanderConfirmation, demanderTexte } from "./interface/fenetres.js";
import { formaterDate, formaterDuree, formaterTaille, nomDeFichier } from "./outils/format.js";
import { creerCarteModele } from "./interface/carte-modele.js";
import { creerCarteTranscription } from "./interface/carte-transcription.js";
import { creerCarteResultat } from "./interface/carte-resultat.js";
import { creerCarteHistorique } from "./interface/carte-historique.js";
import { creerReglages } from "./interface/reglages.js";
import { creerZoneIntervenants } from "./interface/zone-intervenants.js";
import { creerCarteJdr } from "./interface/carte-jdr.js";
import { creerCarteProfils } from "./interface/carte-profils.js";
import { creerListeCaptures } from "./interface/liste-captures.js";
import { transcrireCapture } from "./capture/transcrire-capture.js";
import { transcrireMultipiste } from "./capture/transcrire-multipiste.js";
import { mettreAJourCapture } from "./stockage/captures.js";
import { texteEchecVoix } from "./interface/messages.js";
import { diariserAudio } from "./voix/diariser-audio.js";
import { attribuerIntervenants } from "./voix/attribution.js";

// ---------------------------------------------------------------
// État de l'application
// ---------------------------------------------------------------
let reglages = lireReglages();
// absent | disponible (téléchargé mais pas en mémoire) | verification | telechargement
// | pause | connexion-perdue | chargement | pret (en mémoire) | erreur
let etatModele = "inconnu";
let progression = { recu: 0, total: 0 };
let occupe = false;          // vrai pendant un enregistrement ou une transcription
let demandeArret = false;    // l'utilisateur a demandé d'arrêter la transcription
let minuteurChrono = null;
const enregistreur = new Enregistreur();
let dernierEnregistrement = null;     // { blob, titre } gardé en mémoire pour pouvoir le télécharger
let fichierPartageEnAttente = null;   // { fichier, titre } reçu via le menu « Partager » d'Android
let sourceAudioEnMemoire = null;      // { transcriptionId, audio } gardé pour réécoute / mémorisation voix
const lecteurPassage = creerLecteurPassage();

// Le modèle chargé en mémoire est libéré après 5 minutes sans servir
const DELAI_LIBERATION = 5 * 60 * 1000; // millisecondes
let minuteurLiberation = null;

// Transcriptions qui attendent que le modèle soit prêt
let attentesModele = [];

// ---------------------------------------------------------------
// Mode hors ligne et installation
// ---------------------------------------------------------------
enregistrerServiceWorker({ estOccupe: () => occupe });
preparerBoutonInstallation();

// ---------------------------------------------------------------
// Moteur de transcription (Web Worker)
// ---------------------------------------------------------------
const moteur = new MoteurTranscription({
  surEtat(message) {
    if (message.type === "verification") {
      if (message.present) {
        // Déjà téléchargé : on ne le charge en mémoire qu'au moment de transcrire
        changerEtat("disponible");
        carteModele.afficherDisponible({ qualite: reglages.qualite });
      } else {
        changerEtat("absent");
        carteModele.afficherAbsent({
          qualite: reglages.qualite,
          device: message.device,
          dejaTelecharge: message.dejaTelecharge,
        });
      }
      return;
    }
    if (message.etat === "verification") {
      changerEtat("verification");
      carteModele.afficherVerification();
    } else if (message.etat === "chargement") {
      changerEtat("chargement");
      carteModele.afficherChargement();
    } else if (message.etat === "pret") {
      changerEtat("pret");
      carteModele.afficherPret({ qualite: reglages.qualite, device: message.device, coeurs: message.coeurs });
      programmerLiberation();
    }
  },

  surProgression(recu, total, cible) {
    // Téléchargement des modèles de voix : affiché à part
    if (cible === "voix") {
      if (occupe) carteTranscription.afficherTelechargementVoix(recu, total);
      else zoneIntervenants.afficherTelechargement(recu, total);
      return;
    }
    progression = { recu, total };
    changerEtat("telechargement");
    carteModele.afficherTelechargement(recu, total);
  },

  surErreur(code) {
    // Les transcriptions qui attendaient le modèle reçoivent l'erreur
    finirAttentes(code);
    if (code === "pause") {
      changerEtat("pause");
      carteModele.afficherPause(progression.recu, progression.total);
    } else if (code === "connexion") {
      changerEtat("connexion-perdue");
      carteModele.afficherConnexionPerdue(progression.recu, progression.total);
    } else {
      changerEtat("erreur");
      carteModele.afficherErreur(code);
    }
  },

  surInfo(code) {
    if (code === "repli-processeur") {
      carteModele.afficherInfo(
        "La carte graphique n'a pas fonctionné sur ce téléphone : le processeur est utilisé à la place."
      );
    }
  },
});

function qualiteChoisie() {
  return QUALITES[reglages.qualite];
}

function verifierModele() {
  changerEtat("verification");
  carteModele.afficherVerification();
  moteur.verifier(qualiteChoisie(), reglages.moteur);
}

function preparerModele() {
  // Demande au navigateur de ne pas effacer le modèle pour libérer de la place
  navigator.storage?.persist?.().catch(() => {});
  moteur.preparer(qualiteChoisie(), reglages.moteur, nombreDeCoeurs(reglages.vitesse));
}

// Charge le modèle en mémoire (si besoin) et attend qu'il soit prêt.
// Renvoie une promesse : réussie quand le modèle est prêt, en échec s'il y a une erreur.
function attendreModelePret() {
  if (etatModele === "pret") return Promise.resolve();
  if (!["verification", "telechargement", "chargement"].includes(etatModele)) preparerModele();
  return new Promise((resoudre, rejeter) => attentesModele.push({ resoudre, rejeter }));
}

// Prévient toutes les transcriptions en attente (code = undefined si tout va bien)
function finirAttentes(code) {
  const attentes = attentesModele;
  attentesModele = [];
  for (const { resoudre, rejeter } of attentes) {
    if (code) rejeter(Object.assign(new Error("Modèle indisponible"), { code }));
    else resoudre();
  }
}

// Après 5 minutes sans transcription, on libère la mémoire du téléphone
function programmerLiberation() {
  clearTimeout(minuteurLiberation);
  minuteurLiberation = setTimeout(() => {
    if (occupe || etatModele !== "pret") return;
    moteur.arreter(); // arrête le worker : toute sa mémoire est rendue au téléphone
    changerEtat("disponible");
    carteModele.afficherDisponible({ qualite: reglages.qualite, libere: true });
  }, DELAI_LIBERATION);
}

// Met à jour l'état et active / désactive ce qui doit l'être
function changerEtat(nouvelEtat) {
  etatModele = nouvelEtat;
  if (etatModele === "pret") finirAttentes();
  // On peut lancer une transcription dès que le modèle est sur l'appareil,
  // même s'il n'est pas encore en mémoire (il se chargera à ce moment-là)
  const pretATranscrire = ["pret", "disponible"].includes(etatModele) && !occupe;
  carteTranscription.activer(pretATranscrire);
  // On ne change pas de modèle en plein téléchargement ou chargement
  const reglagesModifiables = !occupe && !["verification", "telechargement", "chargement"].includes(etatModele);
  interfaceReglages.activer(reglagesModifiables);
  zoneIntervenants.activer(!occupe);
  if (champLexique) champLexique.disabled = occupe;
  if (champCorrections) champCorrections.disabled = occupe;
  if (choixTable) choixTable.disabled = occupe;
  if (boutonSauverTable) boutonSauverTable.disabled = occupe;
  if (boutonNouvelleTable) boutonNouvelleTable.disabled = occupe;
  if (boutonSupprimerTable) boutonSupprimerTable.disabled = occupe || !reglages.tableActive;
  carteJdr.activer(!occupe);
  carteProfils?.activer(!occupe);
  listeCaptures.activer(!occupe);

  // Un fichier audio a été reçu via « Partager » d'Android : on le lance dès que possible
  if (pretATranscrire && fichierPartageEnAttente) {
    const { fichier, titre } = fichierPartageEnAttente;
    fichierPartageEnAttente = null;
    choisirEtTraiterFichier(fichier, titre);
  }
}

// La connexion revient : on relance le téléchargement interrompu
window.addEventListener("online", () => {
  if (etatModele === "connexion-perdue") preparerModele();
  else if (etatModele === "absent") verifierModele();
});

// ---------------------------------------------------------------
// Les cartes de l'interface
// ---------------------------------------------------------------
const carteModele = creerCarteModele({
  surTelecharger: () => preparerModele(),
  surPause: () => moteur.pause(),
});

const carteTranscription = creerCarteTranscription({
  langueInitiale: reglages.langue,
  surChangementLangue: (langue) => {
    reglages = enregistrerReglages({ langue });
  },
  surMicro: demarrerEnregistrement,
  surFichier: (fichier) => {
    const titre = fichier.name.replace(/\.[^.]+$/, "") || "Fichier audio";
    choisirEtTraiterFichier(fichier, titre);
  },
  surPauseEnregistrement: basculerPauseEnregistrement,
  surArreterEnregistrement: arreterEnregistrement,
  surAnnulerEnregistrement: annulerEnregistrement,
  surTelechargerAudio: telechargerDernierAudio,
  surArreterTranscription: () => {
    demandeArret = true;
  },
});

const zoneIntervenants = creerZoneIntervenants({
  intervenants: reglages.intervenants,
  nombreVoix: reglages.nombreVoix,
  analyseVoix: reglages.analyseVoix,
  surChangement: (modifications) => {
    reglages = enregistrerReglages(modifications);
    if (modifications.intervenants) verifierModelesVoix();
  },
  surTelecharger: telechargerModelesVoix,
});

// Les modèles de voix sont-ils déjà téléchargés ?
function verifierModelesVoix() {
  moteur
    .demander("verifierVoix")
    .then(({ present }) => zoneIntervenants.afficherEtat({ present }))
    .catch((erreur) => console.error(erreur));
}

// Bouton « Télécharger maintenant » : téléchargement seul (sans chargement en mémoire)
function telechargerModelesVoix() {
  navigator.storage?.persist?.().catch(() => {});
  zoneIntervenants.afficherTelechargement(0, 0);
  moteur
    .demander("preparerVoix", { charger: false, coeurs: nombreDeCoeurs(reglages.vitesse) })
    .then(() => zoneIntervenants.afficherEtat({ present: true }))
    .catch((erreur) => zoneIntervenants.afficherErreur(erreur.code ?? codeErreur(erreur)));
}

// Champ facultatif « Noms propres & vocabulaire (JDR) » et « Corrections automatiques »
const champLexique = document.getElementById("champ-lexique");
if (champLexique) {
  champLexique.value = reglages.lexique;
  const sauvegarderLexique = () => {
    reglages = enregistrerReglages({ lexique: champLexique.value.slice(0, 300) });
  };
  champLexique.addEventListener("input", sauvegarderLexique);
  champLexique.addEventListener("change", sauvegarderLexique);
}

const champCorrections = document.getElementById("champ-corrections");
if (champCorrections) {
  champCorrections.value = reglages.correctionsAuto;
  const sauvegarderCorrections = () => {
    reglages = enregistrerReglages({ correctionsAuto: champCorrections.value.slice(0, 2000) });
  };
  champCorrections.addEventListener("input", sauvegarderCorrections);
  champCorrections.addEventListener("change", sauvegarderCorrections);
}

function appliquerReglesCorrections(phrases) {
  const regles = analyserCorrections(reglages.correctionsAuto);
  return appliquerCorrectionsAuto(phrases, regles);
}

// Préréglages « Tables / Campagnes »
const choixTable = document.getElementById("choix-table");
const boutonSauverTable = document.getElementById("bouton-sauver-table");
const boutonNouvelleTable = document.getElementById("bouton-nouvelle-table");
const boutonSupprimerTable = document.getElementById("bouton-supprimer-table");
const messageTable = document.getElementById("table-message");

function rafraichirTables() {
  if (!choixTable) return;
  const tables = listerTables();
  const active = reglages.tableActive;
  choixTable.replaceChildren(new Option("Aucune table sélectionnée", ""));
  for (const t of tables) choixTable.add(new Option(t.nom, t.id));
  if (tables.some((t) => t.id === active)) {
    choixTable.value = active;
  } else {
    choixTable.value = "";
    if (active) reglages = enregistrerReglages({ tableActive: "" });
  }
  if (boutonSupprimerTable) boutonSupprimerTable.disabled = occupe || !choixTable.value;
}

async function appliquerTable(id) {
  const table = listerTables().find((t) => t.id === id);
  if (!table) {
    reglages = enregistrerReglages({ tableActive: "" });
    if (boutonSupprimerTable) boutonSupprimerTable.disabled = true;
    return;
  }
  reglages = enregistrerReglages({
    tableActive: table.id,
    lexique: table.lexique,
    correctionsAuto: table.correctionsAuto,
    nombreVoix: table.nombreVoix,
    nombreAutres: table.nombreAutres,
  });
  if (champLexique) champLexique.value = table.lexique;
  if (champCorrections) champCorrections.value = table.correctionsAuto;
  zoneIntervenants.definirNombreVoix(table.nombreVoix);
  carteJdr.definirNombreAutres(table.nombreAutres);
  if (table.profilsIds?.length > 0) await carteProfils.definirProfilsActifs(table.profilsIds);
  if (boutonSupprimerTable) boutonSupprimerTable.disabled = occupe;
  if (messageTable) messageTable.textContent = `✓ Table « ${table.nom} » chargée.`;
}

async function enregistrerTableActuelle({ creerNouvelle = false } = {}) {
  const tables = listerTables();
  const existante = !creerNouvelle ? tables.find((t) => t.id === choixTable?.value) : null;
  let id = existante?.id || "";
  let nom = existante?.nom || "";

  if (!existante) {
    const saisi = await demanderTexte({
      titre: "Enregistrer la table / campagne",
      etiquette: "Nom du préréglage (ex. : Campagne Donjon, Réunion…)",
      valeurInitiale: "",
      maxLength: 40,
      libelleValider: "Enregistrer",
    });
    if (!saisi) return;
    nom = saisi;
    id = "";
  }

  const enregistree = sauvegarderTable({
    id,
    nom,
    lexique: reglages.lexique,
    correctionsAuto: reglages.correctionsAuto,
    nombreVoix: reglages.nombreVoix,
    nombreAutres: reglages.nombreAutres,
    profilsIds: carteProfils.profilsActifs.map((p) => p.id),
  });
  if (!enregistree) return;
  reglages = enregistrerReglages({ tableActive: enregistree.id });
  rafraichirTables();
  if (messageTable) {
    messageTable.textContent = existante
      ? `✓ Table « ${enregistree.nom} » mise à jour.`
      : `✓ Table « ${enregistree.nom} » enregistrée.`;
  }
}

choixTable?.addEventListener("change", () => {
  if (messageTable) messageTable.textContent = "";
  appliquerTable(choixTable.value).catch((e) => console.error(e));
});
boutonSauverTable?.addEventListener("click", () => enregistrerTableActuelle({ creerNouvelle: false }));
boutonNouvelleTable?.addEventListener("click", () => enregistrerTableActuelle({ creerNouvelle: true }));
boutonSupprimerTable?.addEventListener("click", async () => {
  const table = listerTables().find((t) => t.id === choixTable?.value);
  if (!table) return;
  const ok = await demanderConfirmation({
    titre: "Supprimer cette table ?",
    texte: `Supprimer le préréglage « ${table.nom} » ? Les transcriptions et profils vocaux sont conservés.`,
    libelleConfirmer: "Supprimer",
  });
  if (!ok) return;
  supprimerTable(table.id);
  reglages = enregistrerReglages({ tableActive: "" });
  rafraichirTables();
  if (messageTable) messageTable.textContent = `Table « ${table.nom} » supprimée.`;
});

// ---------------------------------------------------------------
// Mode JDR : importer une partie, ou la capturer en direct (ordinateur)
// ---------------------------------------------------------------
const carteJdr = creerCarteJdr({
  reglages,
  surReglage: (modifications) => {
    reglages = enregistrerReglages(modifications);
  },
  surImporter: importerPartie,
  surMultipiste: traiterMultipiste,
  // Pendant une capture, l'application est « occupée » : écran gardé allumé,
  // pas de transcription en même temps (elle ralentirait Discord)
  surDebutCapture: () => commencerTravail(),
  surFinCapture: () => {
    finirTravail();
    listeCaptures.rafraichir();
  },
});

const carteProfils = creerCarteProfils({
  moteur,
  coeurs: () => nombreDeCoeurs(reglages.vitesse),
  surDebutTravail: () => commencerTravail(),
  surFinTravail: () => finirTravail(),
  surChangement: (actifs) => zoneIntervenants.afficherProfilsActifs(actifs),
});

const listeCaptures = creerListeCaptures({ surTranscrire: traiterCapture });

// « Importer l'enregistrement d'une partie » : on active la reconnaissance
// des intervenants et on renvoie vers le choix du fichier
function importerPartie() {
  zoneIntervenants.allumer();
  carteTranscription.afficherInfo(
    "Mode JDR : indique le nombre de personnes qui parlent (toi compris), puis choisis " +
      "le fichier de la partie avec « 📁 Choisir un fichier audio »."
  );
  const reduire = matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.getElementById("carte-transcription").scrollIntoView({ behavior: reduire ? "auto" : "smooth" });
}

const carteResultat = creerCarteResultat({
  // Renommage ou correction : on met à jour l'historique (si le texte y est)
  surModification: async (transcription) => {
    if (transcription.id !== undefined) await mettreAJourTranscription(transcription);
  },
  surCorrectionsAuto: (transcription) => appliquerReglesCorrections(transcription.phrases),
  peutEcouter: (t) => Boolean(t?.captureId || (sourceAudioEnMemoire && sourceAudioEnMemoire.transcriptionId === t?.id)),
  surEcouter: async (t, phrase, surFin) => {
    if (!t || !phrase) {
      lecteurPassage.arreter();
      surFin?.();
      return;
    }
    if (t.captureId) {
      await lecteurPassage.lireDepuisCapture(t.captureId, phrase.debut, phrase.fin, surFin);
    } else if (sourceAudioEnMemoire && sourceAudioEnMemoire.transcriptionId === t.id) {
      await lecteurPassage.lireDepuisBuffer(sourceAudioEnMemoire.audio, phrase.debut, phrase.fin, surFin);
    } else {
      surFin?.();
    }
  },
  surMemoriserVoix: (t, numero) => memoriserVoixDepuisResultat(t, numero),
});

async function memoriserVoixDepuisResultat(t, numero) {
  const passages = selectionnerPassagesVoix(t.phrases, numero, { dureeCible: 12 });
  if (passages.length === 0) {
    return {
      message: "Aucun passage exploitable trouvé pour cet intervenant.",
      type: "info",
    };
  }

  let nom = t.intervenants?.[numero]?.nom || `Intervenant ${numero + 1}`;
  if (/^(Intervenant \d+|Autres joueurs)$/i.test(nom)) {
    const saisi = await demanderTexte({
      titre: "Mémoriser cette voix",
      etiquette: "Prénom ou nom du personnage à mémoriser",
      valeurInitiale: nom,
      maxLength: 40,
      libelleValider: "Mémoriser",
    });
    if (!saisi) return null;
    nom = saisi;
    t.intervenants[numero] = { ...t.intervenants[numero], nom };
    if (t.id !== undefined) await mettreAJourTranscription(t);
  }

  const morceaux = [];
  let total = 0;
  for (const p of passages) {
    let ext;
    if (t.captureId) {
      ext = await extraireExtraitCapture(t.captureId, p.debut, p.fin, {
        piste: numero === 0 ? "micro" : "autres",
      });
    } else if (sourceAudioEnMemoire && sourceAudioEnMemoire.transcriptionId === t.id) {
      ext = extraireMono(sourceAudioEnMemoire.audio, p.debut, p.fin);
    }
    if (ext && ext.length > 0) {
      morceaux.push(ext);
      total += ext.length;
    }
  }
  if (total < 1.5 * FREQUENCE_AUDIO) {
    return {
      message: "Passages trop courts pour créer un profil fiable (il faut au moins 1,5 s de parole claire).",
      type: "info",
    };
  }

  const assemble = new Float32Array(total);
  let pos = 0;
  for (const m of morceaux) {
    assemble.set(m, pos);
    pos += m.length;
  }
  const audioPret = pretraiterAudio(assemble);
  const { empreinte, dureeParole } = await moteur.demander(
    "extraireEmpreinte",
    { audio: audioPret, coeurs: nombreDeCoeurs(reglages.vitesse) },
    [audioPret.buffer]
  );
  if (!empreinte || dureeParole < 1.2) {
    return {
      message: "La voix n'est pas assez nette sur ces passages pour être mémorisée.",
      type: "info",
    };
  }

  const { enrichi } = await enregistrerOuEnrichirProfil({ nom, duree: dureeParole, empreinte });
  await carteProfils.rafraichir();
  return {
    message: enrichi
      ? `✓ Profil vocal « ${nom} » enrichi avec cet enregistrement (+${formaterDuree(dureeParole)}).`
      : `✓ Profil vocal « ${nom} » mémorisé (${formaterDuree(dureeParole)} de voix).`,
    type: "succes",
  };
}

const carteHistorique = creerCarteHistorique({
  surOuvrir: (transcription) => {
    carteResultat.afficher(transcription);
    carteResultat.montrer();
  },
  surRenommage: (id, nouveauTitre) => {
    if (carteResultat.idAffiche === id) carteResultat.majTitre(nouveauTitre);
  },
  surSuppression: (id) => {
    if (carteResultat.idAffiche === id) carteResultat.effacer();
  },
});

const interfaceReglages = creerReglages({
  reglages,
  surChangementTheme: (theme) => {
    reglages = enregistrerReglages({ theme });
    window.appliquerThemeApp?.(theme);
  },
  surChangement: (modifications, { rechargerModele = true } = {}) => {
    reglages = enregistrerReglages(modifications);
    if (!rechargerModele) return;
    // Changer de moteur ou de vitesse demande un worker neuf
    // (le nombre de cœurs ne peut être choisi qu'au démarrage du moteur)
    if ("moteur" in modifications || "vitesse" in modifications) moteur.arreter();
    verifierModele();
  },
  surSupprimerModeles: async () => {
    moteur.arreter(); // libère la mémoire
    for (const nom of await caches.keys()) {
      // « transformers-cache » : nom du cache utilisé par Transformers.js
      if (nom === "transformers-cache" || nom.startsWith("transcriptor-moteur-")) {
        await caches.delete(nom);
      }
    }
    await effacerTousLesTelechargements();
    progression = { recu: 0, total: 0 };
    verifierModele();
    if (reglages.intervenants) verifierModelesVoix();
  },
});

// ---------------------------------------------------------------
// Enregistrement au micro
// ---------------------------------------------------------------
async function demarrerEnregistrement() {
  carteTranscription.cacherMessage();
  if (!Enregistreur.estDisponible()) {
    carteTranscription.afficherErreur("micro-indisponible");
    return;
  }
  try {
    await enregistreur.demarrer({ modeGroupe: zoneIntervenants.actif });
  } catch (erreur) {
    console.error(erreur);
    carteTranscription.afficherErreur(codeErreur(erreur));
    return;
  }
  commencerTravail();
  carteTranscription.afficherEnregistrement(enregistreur.peutMettreEnPause);
  minuteurChrono = setInterval(() => {
    carteTranscription.majChrono(enregistreur.duree);
    carteTranscription.majNiveauMicro(enregistreur.niveau(), enregistreur.enPause);
  }, 100);
  // Pendant que vous parlez, le modèle se charge en mémoire en arrière-plan
  // (une éventuelle erreur s'affichera dans la carte du modèle)
  attendreModelePret().catch(() => {});
}

function basculerPauseEnregistrement() {
  if (enregistreur.enPause) {
    if (enregistreur.reprendre()) carteTranscription.afficherPauseEnregistrement(false);
  } else {
    if (enregistreur.mettreEnPause()) carteTranscription.afficherPauseEnregistrement(true);
  }
}

async function arreterEnregistrement() {
  clearInterval(minuteurChrono);
  const marqueurs = carteTranscription.marqueurs;
  const enregistrement = await enregistreur.arreter();
  finirTravail();
  if (!enregistrement || enregistrement.size === 0) {
    carteTranscription.afficherErreur("fichier-vide");
    return;
  }
  const titre = `Enregistrement du ${formaterDate(Date.now())}`;
  // On garde temporairement cet audio en mémoire : même si la transcription échoue,
  // l'utilisateur peut télécharger son enregistrement pour ne rien perdre.
  dernierEnregistrement = { blob: enregistrement, titre };
  carteTranscription.afficherDernierAudio(true);
  await traiterAudio(enregistrement, { titre, source: "micro", marqueurs });
}

function annulerEnregistrement() {
  clearInterval(minuteurChrono);
  enregistreur.annuler();
  finirTravail();
  carteTranscription.afficherDepart();
}

function telechargerDernierAudio() {
  if (!dernierEnregistrement) return;
  const { blob, titre } = dernierEnregistrement;
  const ext = extensionPourMime(blob.type);
  const lien = document.createElement("a");
  lien.href = URL.createObjectURL(blob);
  lien.download = nomDeFichier(titre, ext);
  lien.click();
  setTimeout(() => URL.revokeObjectURL(lien.href), 15000);
}

// Prévient avant de décoder un fichier très volumineux (le navigateur le charge en entier en RAM)
async function choisirEtTraiterFichier(fichier, titre) {
  const estMobile = navigator.userAgentData?.mobile === true || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  const seuil = (estMobile ? 100 : 250) * 1_000_000;
  if (fichier.size > seuil) {
    const ok = await demanderConfirmation({
      titre: "Fichier volumineux",
      texte:
        `Ce fichier pèse ${formaterTaille(fichier.size)}. Pour le lire, le navigateur doit le décompresser ` +
        "entièrement en mémoire vive : sur un appareil avec peu de mémoire, cela peut échouer. Continuer quand même ?",
      libelleConfirmer: "Continuer",
    });
    if (!ok) return;
  }
  await traiterAudio(fichier, { titre, source: "fichier" });
}

// ---------------------------------------------------------------
// Transcription d'un audio (fichier ou enregistrement)
// ---------------------------------------------------------------
async function traiterAudio(fichierAudio, { titre, source, marqueurs = [] }) {
  commencerTravail();
  demandeArret = false;
  carteTranscription.afficherLecture();
  let transcription = null;

  try {
    // Lecture du fichier et chargement du modèle en même temps
    const chargement = attendreModelePret();
    chargement.catch(() => {}); // l'erreur éventuelle est traitée plus bas
    const audio = await decoderAudio(fichierAudio);
    if (etatModele !== "pret") carteTranscription.afficherPreparation();
    await chargement;
    if (audio.duration < 0.3) {
      carteTranscription.afficherErreur("fichier-vide");
      return;
    }

    transcription = {
      titre,
      creeLe: Date.now(),
      duree: audio.duration,
      source,
      langue: reglages.langue,
      qualite: reglages.qualite,
      phrases: [],
      marqueurs: marqueurs.length > 0 ? marqueurs : undefined,
      interrompue: false,
    };
    carteResultat.afficher(transcription, { enCours: true });

    // 1) Reconnaissance des intervenants AVANT Whisper (si activée) :
    //    permet de découper les morceaux sur les changements de voix et d'éviter
    //    de mélanger plusieurs personnes dans le même bloc.
    let resultatDiar = null;
    let infoVoix = null;
    if (zoneIntervenants.actif) {
      try {
        resultatDiar = await diariserAudio(audio, {
          moteur,
          nombreVoix: zoneIntervenants.nombreVoix,
          modeAnalyse: zoneIntervenants.analyseVoix,
          profils: carteProfils.profilsActifs,
          doitArreter: () => demandeArret,
          surAvancement: (numero, total) => carteTranscription.majDiarisation(numero, total),
          pretraiter: pretraiterAudio,
        });
        if (resultatDiar === null) {
          demandeArret = false;
          infoVoix = "Reconnaissance des intervenants arrêtée : la transcription continue sans distinction de voix.";
        }
      } catch (erreur) {
        console.warn("Reconnaissance des intervenants impossible :", erreur);
        infoVoix = texteEchecVoix(erreur.code ?? codeErreur(erreur));
      }
    }

    // 2) Transcription Whisper (guidée par les tours de parole si disponibles)
    const { segments, interrompue } = await transcrireAudio(audio, {
      moteur,
      langue: reglages.langue,
      tours: resultatDiar?.tours ?? null,
      lexique: reglages.lexique,
      decodageSoigne: reglages.decodageSoigne,
      doitArreter: () => demandeArret,
      surAvancement: (segmentsObtenus, numero, total, resteEstime) => {
        transcription.phrases = regrouperEnPhrases(segmentsObtenus);
        carteResultat.afficher(transcription, { enCours: true });
        carteTranscription.majAvancement(numero, total, resteEstime);
      },
    });

    // 3) Attribution des voix aux phrases obtenues
    let segmentsFinaux = segments;
    if (resultatDiar && segments.length > 0) {
      const { segments: attribues, nombre, noms } = attribuerIntervenants(
        segments,
        resultatDiar.tours,
        resultatDiar.noms
      );
      if (nombre > 0) {
        segmentsFinaux = attribues;
        transcription.intervenants = noms.map((nom) => ({ nom }));
      } else if (!infoVoix) {
        infoVoix = "Aucune voix n'a pu être distinguée : le texte est conservé tel quel.";
      }
    }

    transcription.phrases = regrouperEnPhrases(segmentsFinaux);
    appliquerReglesCorrections(transcription.phrases);
    transcription.interrompue = interrompue;

    await sauvegarder(transcription);
    sourceAudioEnMemoire = { transcriptionId: transcription.id, audio };
    carteResultat.afficher(transcription);
    carteResultat.montrer();

    if (transcription.phrases.length === 0) {
      carteTranscription.afficherInfo(
        "Aucune parole n'a été détectée. Vérifie la langue choisie et que le son est assez fort."
      );
    } else if (interrompue) {
      carteTranscription.afficherInfo("Transcription arrêtée. Le texte déjà obtenu est conservé dans l'historique.");
    } else if (infoVoix) {
      carteTranscription.afficherInfo(`✓ Transcription terminée et enregistrée dans l'historique. ${infoVoix}`);
    } else {
      carteTranscription.afficherInfo("✓ Transcription terminée et enregistrée dans l'historique.");
    }
  } catch (erreur) {
    console.error(erreur);
    carteTranscription.afficherErreur(erreur.code ?? codeErreur(erreur));
    // On garde quand même ce qui a déjà été transcrit
    if (transcription?.phrases.length > 0) {
      transcription.interrompue = true;
      await sauvegarder(transcription);
      carteResultat.afficher(transcription);
    } else {
      carteResultat.effacer();
    }
  } finally {
    finirTravail();
  }
}

// ---------------------------------------------------------------
// Transcription d'une capture en direct (Mode JDR), après la session
// ---------------------------------------------------------------
async function traiterCapture(fiche) {
  const reduire = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!["pret", "disponible", "chargement"].includes(etatModele)) {
    carteTranscription.afficherInfo(
      "Le modèle de reconnaissance vocale doit d'abord être téléchargé (carte tout en haut), " +
        "puis appuie de nouveau sur « 📝 Transcrire » dans le Mode JDR."
    );
    document.getElementById("carte-modele").scrollIntoView({ behavior: reduire ? "auto" : "smooth" });
    return;
  }
  if (fiche.avancement) {
    const memeReglages = fiche.avancement.langue === reglages.langue && fiche.avancement.qualite === reglages.qualite;
    if (!memeReglages) {
      const nomLangue = LANGUES.find((l) => l.code === fiche.avancement.langue)?.nom ?? fiche.avancement.langue;
      const nomQualite = QUALITES[fiche.avancement.qualite]?.nom ?? fiche.avancement.qualite;
      const ok = await demanderConfirmation({
        titre: "Repartir du début ?",
        texte:
          `Une transcription est déjà commencée (${nomLangue}, qualité « ${nomQualite} »). ` +
          "Tes réglages actuels sont différents : continuer effacera cet avancement et repartira du début. " +
          "Pour reprendre là où tu t'es arrêté, remets cette langue et cette qualité.",
        libelleConfirmer: "Repartir du début",
      });
      if (!ok) return;
    }
  } else if (fiche.transcription?.id) {
    const ok = await demanderConfirmation({
      titre: "Transcrire à nouveau ?",
      texte: "Cette capture a déjà été transcrite. La transcrire à nouveau (par exemple avec une autre qualité) ?",
      libelleConfirmer: "Transcrire à nouveau",
    });
    if (!ok) return;
  }
  commencerTravail();
  demandeArret = false;
  carteTranscription.afficherLecture();
  document.getElementById("carte-transcription").scrollIntoView({ behavior: reduire ? "auto" : "smooth" });

  const transcription = {
    titre: fiche.titre,
    creeLe: Date.now(),
    duree: fiche.echantillons / FREQUENCE_AUDIO,
    source: "capture",
    captureId: fiche.id,
    langue: reglages.langue,
    qualite: reglages.qualite,
    phrases: [],
    marqueurs: Array.isArray(fiche.marqueurs) && fiche.marqueurs.length > 0 ? fiche.marqueurs : undefined,
    intervenants: [{ nom: fiche.nomJoueur }],
    interrompue: false,
  };
  const etapes = { micro: "Transcription de ta piste (1/2)…", autres: "Transcription de la piste des autres joueurs (2/2)…" };

  try {
    const chargement = attendreModelePret();
    chargement.catch(() => {});
    if (etatModele !== "pret") carteTranscription.afficherPreparation();
    await chargement;
    carteResultat.afficher(transcription, { enCours: true });

    const resultat = await transcrireCapture(fiche, {
      moteur,
      langue: reglages.langue,
      qualite: reglages.qualite,
      lexique: reglages.lexique,
      decodageSoigne: reglages.decodageSoigne,
      modeAnalyse: reglages.analyseVoix,
      profils: carteProfils.profilsActifs,
      doitArreter: () => demandeArret,
      surTexte: (phrases, intervenants) => {
        transcription.phrases = phrases;
        transcription.intervenants = intervenants;
        carteResultat.afficher(transcription, { enCours: true });
      },
      surAvancement: (piste, numero, total, resteEstime) =>
        carteTranscription.majAvancement(numero, total, resteEstime, etapes[piste]),
      surDiarisation: (numero, total) => carteTranscription.majDiarisation(numero, total),
    });

    if (resultat.interrompue) {
      carteResultat.afficher(transcription);
      carteTranscription.afficherInfo(
        "Transcription mise en pause. Appuie de nouveau sur « 📝 Transcrire » dans le Mode JDR : " +
          "elle reprendra là où elle s'est arrêtée (avec la même langue et la même qualité)."
      );
      return;
    }

    transcription.phrases = resultat.phrases;
    appliquerReglesCorrections(transcription.phrases);
    transcription.intervenants = resultat.intervenants;
    await sauvegarder(transcription);
    // La capture garde le lien vers son texte ; l'avancement n'est plus utile
    fiche.transcription = { id: transcription.id, le: Date.now() };
    fiche.avancement = null;
    await mettreAJourCapture(fiche).catch((e) => console.error(e));

    carteResultat.afficher(transcription);
    carteResultat.montrer();
    const fin = `✓ Transcription terminée (${formaterDuree(transcription.duree)} de partie) et enregistrée dans l'historique.`;
    carteTranscription.afficherInfo(resultat.infoVoix ? `${fin} ${resultat.infoVoix}` : `${fin} Renomme les intervenants dans le résultat.`);
  } catch (erreur) {
    console.error(erreur);
    carteTranscription.afficherErreur(erreur.code ?? codeErreur(erreur));
    if (transcription.phrases.length > 0) carteResultat.afficher(transcription);
  } finally {
    finirTravail();
    listeCaptures.rafraichir();
  }
}

// ---------------------------------------------------------------
// Transcription multipiste synchronisée (Mode JDR : 1 fichier par joueur)
// ---------------------------------------------------------------
async function traiterMultipiste(pistes) {
  const reduire = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!["pret", "disponible", "chargement"].includes(etatModele)) {
    carteTranscription.afficherInfo(
      "Le modèle de reconnaissance vocale doit d'abord être téléchargé (carte tout en haut), " +
        "puis relance la transcription multipiste."
    );
    document.getElementById("carte-modele").scrollIntoView({ behavior: reduire ? "auto" : "smooth" });
    return;
  }

  commencerTravail();
  demandeArret = false;
  carteTranscription.afficherLecture();
  document.getElementById("carte-transcription").scrollIntoView({ behavior: reduire ? "auto" : "smooth" });

  const transcription = {
    titre: `Partie multipiste du ${formaterDate(Date.now())}`,
    creeLe: Date.now(),
    duree: 0,
    source: "multipiste",
    langue: reglages.langue,
    qualite: reglages.qualite,
    phrases: [],
    intervenants: pistes.map((p, i) => ({ nom: p.nom || `Joueur ${i + 1}` })),
    interrompue: false,
  };

  try {
    const chargement = attendreModelePret();
    chargement.catch(() => {});
    if (etatModele !== "pret") carteTranscription.afficherPreparation();
    await chargement;
    carteResultat.afficher(transcription, { enCours: true });

    const resultat = await transcrireMultipiste(pistes, {
      moteur,
      langue: reglages.langue,
      lexique: reglages.lexique,
      decodageSoigne: reglages.decodageSoigne,
      doitArreter: () => demandeArret,
      surTexte: (phrases, intervenants) => {
        transcription.phrases = phrases;
        transcription.intervenants = intervenants;
        carteResultat.afficher(transcription, { enCours: true });
      },
      surAvancement: (idxPiste, totalPistes, nomPiste, numero, total, resteEstime) =>
        carteTranscription.majAvancement(
          numero,
          total,
          resteEstime,
          `Piste ${idxPiste + 1}/${totalPistes} (${nomPiste})…`
        ),
    });

    transcription.phrases = resultat.phrases;
    appliquerReglesCorrections(transcription.phrases);
    transcription.intervenants = resultat.intervenants;
    transcription.duree = resultat.duree;
    transcription.interrompue = resultat.interrompue;

    await sauvegarder(transcription);
    carteResultat.afficher(transcription);
    carteResultat.montrer();

    if (transcription.phrases.length === 0) {
      carteTranscription.afficherInfo("Aucune parole n'a été détectée sur les pistes importées.");
    } else if (resultat.interrompue) {
      carteTranscription.afficherInfo("Transcription arrêtée. Ce qui a déjà été transcrit est conservé dans l'historique.");
    } else {
      carteTranscription.afficherInfo(
        `✓ Transcription multipiste terminée (${pistes.length} pistes) et enregistrée dans l'historique.`
      );
    }
  } catch (erreur) {
    console.error(erreur);
    carteTranscription.afficherErreur(erreur.code ?? codeErreur(erreur));
    if (transcription.phrases.length > 0) {
      transcription.interrompue = true;
      await sauvegarder(transcription);
      carteResultat.afficher(transcription);
    }
  } finally {
    finirTravail();
  }
}

// Enregistre dans l'historique (si le texte n'est pas vide)
async function sauvegarder(transcription) {
  if (transcription.phrases.length === 0) return;
  try {
    transcription.id = await ajouterTranscription(transcription);
    await carteHistorique.rafraichir();
  } catch (erreur) {
    console.error("Sauvegarde impossible :", erreur);
  }
}

function commencerTravail() {
  occupe = true;
  clearTimeout(minuteurLiberation);
  garderEcranAllume();
  changerEtat(etatModele);
}

function finirTravail() {
  occupe = false;
  laisserEcranSEteindre();
  changerEtat(etatModele);
  if (etatModele === "pret") programmerLiberation();
}

// Évite de perdre un enregistrement en fermant la page par erreur
window.addEventListener("beforeunload", (e) => {
  if (occupe) e.preventDefault();
});

// ---------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------
const elVersion = document.getElementById("app-version");
if (elVersion && window.VERSION_APP) elVersion.textContent = window.VERSION_APP;

async function verifierPartage() {
  const partage = await recupererFichierPartage();
  if (!partage) return;
  if (["pret", "disponible"].includes(etatModele) && !occupe) {
    choisirEtTraiterFichier(partage.fichier, partage.titre);
  } else {
    fichierPartageEnAttente = partage;
    carteTranscription.afficherInfo(
      `Fichier audio reçu (« ${partage.titre} »). Télécharge le modèle ci-dessus si besoin : la transcription démarrera dès qu'il sera prêt.`
    );
  }
}

rafraichirTables();
carteHistorique.rafraichir();
listeCaptures.rafraichir();
verifierModele();
if (reglages.intervenants) verifierModelesVoix();
verifierPartage();
