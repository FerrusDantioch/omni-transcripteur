// ==========================================================
// Réglages de l'utilisateur (qualité, moteur, vitesse, langue, intervenants, Mode JDR).
// Ils sont gardés dans le « localStorage » du navigateur :
// un petit espace de stockage simple, qui reste sur l'appareil.
// ==========================================================

import {
  QUALITES,
  QUALITE_PAR_DEFAUT,
  MOTEURS,
  MOTEUR_PAR_DEFAUT,
  VITESSES,
  VITESSE_PAR_DEFAUT,
  THEMES,
  THEME_PAR_DEFAUT,
  LANGUES,
  LANGUE_PAR_DEFAUT,
} from "../config.js";

const CLE = "transcriptor-reglages";

// Numéro de version des réglages. Version 2 : le moteur par défaut passe de
// « Automatique » à « Processeur » (la carte graphique figeait le téléphone).
const VERSION_REGLAGES = 2;

const ANALYSE_PAR_DEFAUT =
  typeof navigator !== "undefined" &&
  (navigator.userAgentData?.mobile === true || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || ""))
    ? "standard"
    : "approfondie";

// Lit les réglages enregistrés (ou les valeurs par défaut)
export function lireReglages() {
  let enregistres = {};
  try {
    enregistres = JSON.parse(localStorage.getItem(CLE)) || {};
  } catch {
    // Stockage indisponible (navigation privée…) : on garde les valeurs par défaut
  }
  // Anciens réglages : « Automatique » était seulement la valeur par défaut,
  // on passe donc au nouveau défaut « Processeur »
  if ((enregistres.version ?? 1) < 2 && enregistres.moteur === "auto") {
    delete enregistres.moteur;
  }
  return {
    theme: enregistres.theme in THEMES ? enregistres.theme : THEME_PAR_DEFAUT,
    qualite: enregistres.qualite in QUALITES ? enregistres.qualite : QUALITE_PAR_DEFAUT,
    moteur: enregistres.moteur in MOTEURS ? enregistres.moteur : MOTEUR_PAR_DEFAUT,
    vitesse: enregistres.vitesse in VITESSES ? enregistres.vitesse : VITESSE_PAR_DEFAUT,
    decodageSoigne: enregistres.decodageSoigne === true,
    // Reconnaissance des intervenants : désactivée par défaut, nombre de voix automatique
    intervenants: enregistres.intervenants === true,
    nombreVoix: ["auto", "2", "3", "4", "5", "6", "7", "8"].includes(enregistres.nombreVoix)
      ? enregistres.nombreVoix
      : "auto",
    analyseVoix: ["standard", "approfondie"].includes(enregistres.analyseVoix)
      ? enregistres.analyseVoix
      : ANALYSE_PAR_DEFAUT,
    // Mode JDR, capture en direct : mon nom, nombre d'autres joueurs, où tourne Discord
    nomJoueur: typeof enregistres.nomJoueur === "string" && enregistres.nomJoueur.trim()
      ? enregistres.nomJoueur.trim().slice(0, 40)
      : "Moi",
    nombreAutres: ["auto", "1", "2", "3", "4", "5", "6", "7", "8"].includes(enregistres.nombreAutres)
      ? enregistres.nombreAutres
      : "auto",
    sourceDiscord: enregistres.sourceDiscord === "onglet" ? "onglet" : "application",
    langue: LANGUES.some((l) => l.code === enregistres.langue)
      ? enregistres.langue
      : LANGUE_PAR_DEFAUT,
    lexique: typeof enregistres.lexique === "string" ? enregistres.lexique.slice(0, 300) : "",
    correctionsAuto: typeof enregistres.correctionsAuto === "string" ? enregistres.correctionsAuto.slice(0, 2000) : "",
    tableActive: typeof enregistres.tableActive === "string" ? enregistres.tableActive : "",
    utiliserProfils: enregistres.utiliserProfils !== false,
  };
}

// Enregistre une partie des réglages, par exemple { langue: "en" }
export function enregistrerReglages(modifications) {
  const reglages = { ...lireReglages(), ...modifications };
  try {
    localStorage.setItem(CLE, JSON.stringify({ ...reglages, version: VERSION_REGLAGES }));
  } catch {
    // Pas grave : le réglage s'appliquera seulement jusqu'à la fermeture
  }
  return reglages;
}
