// ==========================================================
// Web Worker de transcription.
//
// Un « Web Worker » est un programme qui tourne à côté de la page,
// sur un autre cœur du processeur. Le modèle Whisper y fait ses
// calculs lourds sans jamais figer l'interface.
//
// La page et le worker se parlent par messages :
//   page → worker : { type: "verifier" | "preparer" | "pause" | "transcrire"
//                      | "verifierVoix" | "preparerVoix" | "analyserVoix" | "regrouperVoix", … }
//   worker → page : { type: "etat" | "progression" | "resultat" | "erreur", … }
// ==========================================================

import { env, pipeline, ModelRegistry } from "../../vendor/transformers/transformers.min.js";
import {
  telechargerAvecReprise,
  octetsDejaTelecharges,
  effacerTelechargement,
  ErreurConnexion,
} from "./telechargement-reprise.js";
import { codeErreur } from "./erreurs.js";
import { compressionPourQualite } from "../config.js";
import { estSortieSuspecte } from "./assemblage.js";
import {
  fichiersModelesVoix,
  chargerModelesVoix,
  modelesVoixCharges,
  analyserFenetre,
  calculerEmpreinteAudio,
} from "../voix/analyse-voix.js";
import { regrouperAvecProfils } from "../voix/regroupement.js";

const TACHE = "automatic-speech-recognition";

// Fichiers du moteur de calcul (ONNX Runtime), copiés dans le projet
const URL_MOTEUR_MJS = new URL("../../vendor/transformers/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href;
const URL_MOTEUR_WASM = new URL("../../vendor/transformers/ort-wasm-simd-threaded.asyncify.wasm", import.meta.url).href;
// Le nom contient la version : changer de version = nouveau téléchargement
const CACHE_MOTEUR = "transcriptor-moteur-1.31.0-dev.20260914";

// Niveau de compression des fichiers du modèle selon le moteur.
// L'encodeur est donné sous deux noms (« encoder_model » et « model ») :
// défaut connu de Transformers.js 4.3.0 pour lister et charger les fichiers.
function compression(device, optionsCompression) {
  return compressionPourQualite(optionsCompression, device);
}

// --- Réglages de Transformers.js ---
env.allowLocalModels = false; // les modèles viennent de Hugging Face (puis du cache)
env.useBrowserCache = true;   // garde les modèles dans le Cache du navigateur
env.useWasmCache = false;     // le moteur est géré par nous (voir assurerMoteur)
env.backends.onnx.wasm.wasmPaths = { mjs: URL_MOTEUR_MJS, wasm: URL_MOTEUR_WASM };

// --- État du worker ---
let transcripteur = null;     // le modèle chargé en mémoire
let configChargee = null;     // { modele, device }
let controleurModele = null;  // permet de mettre le téléchargement Whisper en pause
let controleurVoix = null;    // évite de lancer deux téléchargements de voix en même temps

self.addEventListener("message", async (evenement) => {
  const message = evenement.data;
  try {
    if (message.type === "verifier") await verifier(message);
    else if (message.type === "preparer") await preparer(message);
    else if (message.type === "pause") controleurModele?.abort(new DOMException("Pause", "AbortError"));
    else if (message.type === "transcrire") await transcrire(message);
    else if (message.type === "verifierVoix") envoyer({ type: "resultat", id: message.id, present: await voixEnCache() });
    else if (message.type === "preparerVoix") await preparerVoix(message);
    else if (message.type === "analyserVoix") await analyserVoix(message);
    else if (message.type === "regrouperVoix") regrouperVoix(message);
    else if (message.type === "extraireEmpreinte") await extraireEmpreinte(message);
  } catch (erreur) {
    const code = codeErreur(erreur);
    // Pause et coupure de connexion sont prévues : inutile de les signaler en rouge
    if (!["pause", "connexion", "hors-ligne"].includes(code)) console.error(erreur);
    envoyer({
      type: "erreur",
      id: message.id,
      operation: message.type,
      code,
      detail: String(erreur?.message ?? erreur),
    });
  }
});

function envoyer(message) {
  self.postMessage(message);
}

// ---------------------------------------------------------------
// 1) Vérifier si le modèle est déjà sur l'appareil
// ---------------------------------------------------------------
async function verifier({ modele, moteur, ...comp }) {
  const device = await choisirDevice(moteur);
  const present = (await moteurEnCache()) && (await modeleEnCache(modele, device, comp));
  envoyer({
    type: "verification",
    present,
    device,
    dejaTelecharge: present ? 0 : await octetsDejaTelecharges(),
  });
}

// ---------------------------------------------------------------
// 2) Préparer : télécharger si besoin, puis charger en mémoire
// ---------------------------------------------------------------
async function preparer({ modele, moteur, coeurs, ...comp }) {
  controleurModele = new AbortController();
  const { signal } = controleurModele;
  // Nombre de cœurs du processeur : n'a d'effet qu'avant le tout premier
  // chargement (pour en changer, la page relance un worker neuf)
  if (!transcripteur && !modelesVoixCharges()) env.backends.onnx.wasm.numThreads = coeurs || 2;
  const device = await choisirDevice(moteur);
  try {
    await charger(modele, device, comp, signal);
  } catch (erreur) {
    const code = codeErreur(erreur);
    // Si la carte graphique pose problème, on se rabat sur le processeur
    if (device === "webgpu" && moteur === "auto" && !["pause", "connexion", "hors-ligne", "espace"].includes(code)) {
      console.warn("WebGPU indisponible, passage au processeur :", erreur);
      envoyer({ type: "info", code: "repli-processeur" });
      await charger(modele, "wasm", comp, signal);
    } else {
      throw erreur;
    }
  } finally {
    if (controleurModele?.signal === signal) controleurModele = null;
  }
}

async function charger(modele, device, comp, signal) {
  const dtype = compression(device, comp);
  const options = { dtype, device };
  const config = `${modele}|${device}|${dtype.encoder_model}|${dtype.decoder_model_merged}`;

  // Déjà chargé avec les mêmes réglages : rien à faire
  if (transcripteur && configChargee === config) {
    envoyer({ type: "etat", etat: "pret", device, coeurs: coeursUtilises() });
    return;
  }

  // a) Liste des fichiers à télécharger (moteur + modèle).
  //    On compte aussi ce qui est déjà en cache, pour que la barre de
  //    progression reste cohérente après une reprise.
  envoyer({ type: "etat", etat: "verification" });
  const aTelecharger = [];
  let dejaEnCache = 0;
  const moteurGarde = await caches.open(CACHE_MOTEUR).then((c) => c.match(URL_MOTEUR_WASM));
  if (moteurGarde) {
    dejaEnCache += tailleReponse(moteurGarde);
  } else {
    aTelecharger.push({ url: URL_MOTEUR_WASM, cache: CACHE_MOTEUR, taille: await tailleFichier(URL_MOTEUR_WASM) });
  }
  if (!(await modeleEnCache(modele, device, comp))) {
    if (!navigator.onLine) throw new ErreurHorsLigne();
    const fichiers = await ModelRegistry.get_pipeline_files(TACHE, modele, options);
    const cacheModeles = await caches.open(env.cacheKey);
    for (const fichier of fichiers) {
      const url = urlDistante(modele, fichier);
      // On regarde nous-mêmes dans le cache (la bibliothèque garde en mémoire
      // d'anciennes réponses, qui peuvent être périmées après une reprise)
      const garde = await cacheModeles.match(url);
      if (garde) {
        dejaEnCache += tailleReponse(garde);
        continue;
      }
      const infos = await ModelRegistry.get_file_metadata(modele, fichier, options);
      aTelecharger.push({ url, cache: env.cacheKey, taille: infos.size });
    }
  }

  // b) Téléchargement, fichier après fichier, avec reprise
  if (aTelecharger.length > 0) {
    if (!navigator.onLine) throw new ErreurHorsLigne();
    await telechargerTout(aTelecharger, dejaEnCache, "modele", signal);
  }

  // c) Chargement en mémoire (depuis le cache, sans internet)
  envoyer({ type: "etat", etat: "chargement", device });
  env.backends.onnx.wasm.wasmBinary = await lireMoteur();
  await transcripteur?.dispose();
  transcripteur = null;
  configChargee = null;
  const nouveau = await pipeline(TACHE, modele, options);

  // Sur carte graphique, un petit essai à vide permet de détecter tout
  // de suite un téléphone incompatible (et prépare les calculs).
  if (device === "webgpu") {
    await nouveau(new Float32Array(16000), { language: "fr", task: "transcribe" });
  }

  transcripteur = nouveau;
  configChargee = config;
  envoyer({ type: "etat", etat: "pret", device, coeurs: coeursUtilises() });
}

// « cible » indique à la page quelle barre de progression mettre à jour
// (« modele » : Whisper ; « voix » : modèles de reconnaissance des voix)
async function telechargerTout(liste, dejaEnCache, cible, signal) {
  const total = dejaEnCache + liste.reduce((somme, f) => somme + (f.taille || 0), 0);
  let termine = dejaEnCache; // octets des fichiers déjà complets

  for (const fichier of liste) {
    const blob = await telechargerAvecReprise(fichier.url, {
      signal,
      surProgression: (recu) => {
        envoyer({ type: "progression", recu: termine + recu, total, cible });
      },
    });
    // On range le fichier complet dans le Cache du navigateur
    // (l'adresse du fichier sert de « clé » pour le retrouver)…
    const cache = await caches.open(fichier.cache);
    await cache.put(
      fichier.url,
      new Response(blob, {
        headers: {
          "content-type": blob.type || "application/octet-stream",
          "content-length": String(blob.size),
        },
      })
    );
    // … puis on supprime les morceaux devenus inutiles
    await effacerTelechargement(fichier.url);
    termine += fichier.taille || blob.size;
    envoyer({ type: "progression", recu: termine, total, cible });
  }

  // Ménage : anciennes versions du moteur
  for (const nom of await caches.keys()) {
    if (nom.startsWith("transcriptor-moteur-") && nom !== CACHE_MOTEUR) await caches.delete(nom);
  }
}

// ---------------------------------------------------------------
// 3) Transcrire un morceau d'audio (30 secondes au maximum)
// ---------------------------------------------------------------
async function transcrire({ id, audio, langue, prompt = "", decodageSoigne = false }) {
  if (!transcripteur) throw new Error("Le modèle n'est pas chargé.");
  const duree = audio.length / 16000; // en secondes
  let sortie;
  try {
    sortie = await appelerWhisper(audio, langue, duree, { prompt, decodageSoigne });
    // Repli ciblé sur ce seul morceau s'il contient une boucle ou une anomalie manifeste
    if (estSortieSuspecte(sortie?.text || "", duree)) {
      try {
        const relance = await transcripteur(audio, {
          language: langue,
          task: "transcribe",
          return_timestamps: true,
          no_repeat_ngram_size: 6,
          do_sample: true,
          temperature: 0.25,
          num_beams: 1,
          max_new_tokens: Math.min(400, Math.ceil(duree * 8) + 25),
        });
        if (relance?.text?.trim() && !estSortieSuspecte(relance.text, duree)) {
          sortie = relance;
        }
      } catch {
        // On conserve la sortie initiale si la relance échoue
      }
    }
  } catch (erreur) {
    // Whisper n'a produit aucun mot pour ce morceau (bruit, musique…) :
    // la bibliothèque plante au lieu de renvoyer un texte vide. On l'ignore.
    if (String(erreur?.message).includes("token_ids must be a non-empty array")) {
      envoyer({ type: "resultat", id, segments: [], texte: "" });
      return;
    }
    throw erreur;
  }
  const segments = (sortie.chunks || []).map((c) => ({
    debut: c.timestamp?.[0] ?? null,
    fin: c.timestamp?.[1] ?? null,
    texte: c.text,
  }));
  envoyer({ type: "resultat", id, segments, texte: sortie.text });
}

async function appelerWhisper(audio, langue, duree, { prompt = "", decodageSoigne = false } = {}) {
  const numBeams = decodageSoigne ? 2 : 1;
  const maxNewTokens = Math.min(400, Math.ceil(duree * 8) + 25);
  const optionsBase = {
    language: langue,
    task: "transcribe",
    return_timestamps: true,
    // Garde-fous contre les « boucles » de Whisper :
    // - une même suite de 6 jetons (bouts de mots) ne peut pas revenir ;
    //   (assoupli de 4 à 6 pour éviter d'altérer les expressions françaises courantes)
    // - le nombre de jetons est limité selon la durée.
    no_repeat_ngram_size: 6,
    num_beams: numBeams,
    max_new_tokens: maxNewTokens,
  };

  const textePrompt = (prompt || "").trim();
  if (textePrompt) {
    try {
      const sortiePrompt = await appelerWhisperAvecPrompt(audio, duree, textePrompt, optionsBase);
      if (sortiePrompt) return sortiePrompt;
    } catch (erreur) {
      // Si la bibliothèque ou un modèle particulier refuse le préfixe, on retombe
      // proprement sur la transcription standard sans jamais bloquer l'utilisateur.
      if (String(erreur?.message).includes("token_ids must be a non-empty array")) throw erreur;
      console.warn("Conditionnement par prompt ignoré pour ce morceau :", erreur);
    }
  }

  return transcripteur(audio, optionsBase);
}

async function appelerWhisperAvecPrompt(audio, duree, textePrompt, optionsBase) {
  const tokenizer = transcripteur.tokenizer;
  const model = transcripteur.model;
  const processor = transcripteur.processor;
  if (!tokenizer || !model || !processor) return null;

  const startOfPrev = tokenizer.convert_tokens_to_ids("<|startofprev|>");
  if (!Number.isInteger(startOfPrev) || startOfPrev < 0) return null;

  const promptTokens = tokenizer.encode(" " + textePrompt, { add_special_tokens: false }).slice(0, 80);
  if (!Array.isArray(promptTokens) || promptTokens.length === 0) return null;

  const genConfig = model._prepare_generation_config(null, optionsBase);
  const initTokens = model._retrieve_init_tokens(genConfig);
  const decoderInputIds = [startOfPrev, ...promptTokens, ...initTokens];

  const { input_features } = await processor(audio);
  const sequences = await model.generate({
    inputs: input_features,
    decoder_input_ids: decoderInputIds,
    ...optionsBase,
  });

  const tokensBruts = sequences[0].tolist();
  const tokens = tokensBruts.slice(1 + promptTokens.length);
  const feConfig = processor.feature_extractor?.config;
  const timePrecision =
    feConfig?.chunk_length && model.config?.max_source_positions
      ? feConfig.chunk_length / model.config.max_source_positions
      : 0.02;

  const [text, meta] = tokenizer._decode_asr(
    [{ tokens, stride: [duree, 0, 0] }],
    { time_precision: timePrecision, return_timestamps: true, force_full_sequences: false }
  );
  return { text, chunks: meta?.chunks || [] };
}

// ---------------------------------------------------------------
// 4) Reconnaissance des intervenants (voir js/voix/)
// ---------------------------------------------------------------

// Les modèles de voix sont-ils tous dans le cache ?
async function voixEnCache() {
  const cache = await caches.open(env.cacheKey);
  for (const url of fichiersModelesVoix()) {
    if (!(await cache.match(url))) return false;
  }
  return true;
}

// S'assure que le moteur ONNX Runtime WASM est prêt avec le bon nombre de cœurs
async function assurerMoteurWasm(coeurs = 2) {
  if (!transcripteur && !modelesVoixCharges()) {
    env.backends.onnx.wasm.numThreads = coeurs || 2;
  }
  const dejaEnCache = await moteurEnCache();
  if (!dejaEnCache) {
    if (!navigator.onLine) throw new ErreurHorsLigne();
    await telechargerTout(
      [{ url: URL_MOTEUR_WASM, cache: CACHE_MOTEUR, taille: await tailleFichier(URL_MOTEUR_WASM) }],
      0,
      "voix"
    );
  }
  if (!env.backends.onnx.wasm.wasmBinary) {
    env.backends.onnx.wasm.wasmBinary = await lireMoteur();
  }
}

// Télécharge (si besoin, avec reprise) puis charge les modèles de voix.
// « charger: false » : téléchargement seul (bouton « Télécharger maintenant »).
async function preparerModelesVoixInterne({ charger = true, coeurs = 2 } = {}) {
  if (modelesVoixCharges()) return;
  const cache = await caches.open(env.cacheKey);
  const liste = [];
  let dejaEnCache = 0;
  for (const url of fichiersModelesVoix()) {
    const garde = await cache.match(url);
    if (garde) dejaEnCache += tailleReponse(garde);
    else liste.push({ url, cache: env.cacheKey, taille: await tailleFichier(url) });
  }
  if (liste.length > 0) {
    if (controleurVoix) throw new Error("Les modèles de voix sont déjà en cours de téléchargement.");
    if (!navigator.onLine) throw new ErreurHorsLigne();
    controleurVoix = new AbortController();
    const { signal } = controleurVoix;
    try {
      await telechargerTout(liste, dejaEnCache, "voix", signal);
    } finally {
      if (controleurVoix?.signal === signal) controleurVoix = null;
    }
  }
  if (charger) {
    await assurerMoteurWasm(coeurs);
    await chargerModelesVoix();
  }
}

async function preparerVoix({ id, charger = true, coeurs = 2 }) {
  await preparerModelesVoixInterne({ charger, coeurs });
  envoyer({ type: "resultat", id });
}

async function extraireEmpreinte({ id, audio, coeurs = 2 }) {
  await preparerModelesVoixInterne({ charger: true, coeurs });
  const { empreinte, dureeParole } = await calculerEmpreinteAudio(audio);
  const transferts = empreinte ? [empreinte.buffer] : [];
  self.postMessage({ type: "resultat", id, empreinte, dureeParole }, transferts);
}

async function analyserVoix({ id, audio, decalage, fenetre = 0 }) {
  const elements = await analyserFenetre(audio, decalage, fenetre);
  // Les empreintes et probabilités sont « transférées » à la page sans copie
  const transferts = [];
  for (const e of elements) {
    if (e.empreinte) transferts.push(e.empreinte.buffer);
    if (e.probsActives) transferts.push(e.probsActives.buffer);
  }
  self.postMessage({ type: "resultat", id, elements }, transferts);
}

function regrouperVoix({ id, elements, nombreVoix, profils = [] }) {
  const { etiquettes, noms } = regrouperAvecProfils(elements, { nombreVoix, profils });
  envoyer({ type: "resultat", id, etiquettes, noms });
}

// ---------------------------------------------------------------
// Petits outils
// ---------------------------------------------------------------

class ErreurHorsLigne extends Error {
  constructor() {
    super("Hors ligne");
    this.name = "ErreurHorsLigne";
  }
}

// Choisit « webgpu » (carte graphique) ou « wasm » (processeur)
async function choisirDevice(moteur) {
  if (moteur === "wasm") return "wasm";
  let adaptateur = null;
  try {
    adaptateur = await navigator.gpu?.requestAdapter();
  } catch {
    adaptateur = null;
  }
  if (adaptateur) return "webgpu";
  return "wasm"; // pas de carte graphique utilisable : processeur
}

// Adresse d'un fichier du modèle sur Hugging Face (c'est aussi sa clé dans le cache)
function urlDistante(modele, fichier) {
  const chemin = env.remotePathTemplate
    .replaceAll("{model}", modele)
    .replaceAll("{revision}", "main");
  return new URL(chemin + fichier, env.remoteHost).href;
}

async function modeleEnCache(modele, device, comp) {
  try {
    return await ModelRegistry.is_pipeline_cached(TACHE, modele, { dtype: compression(device, comp), device });
  } catch {
    return false;
  }
}

// Nombre de cœurs réellement utilisés (1 si le calcul multi-cœurs est impossible)
function coeursUtilises() {
  return self.crossOriginIsolated ? env.backends.onnx.wasm.numThreads || 1 : 1;
}

// Taille d'un fichier rangé dans le cache
function tailleReponse(reponse) {
  return Number(reponse.headers.get("content-length")) || 0;
}

async function moteurEnCache() {
  const cache = await caches.open(CACHE_MOTEUR);
  return (await cache.match(URL_MOTEUR_WASM)) !== undefined;
}

async function lireMoteur() {
  const cache = await caches.open(CACHE_MOTEUR);
  const reponse = await cache.match(URL_MOTEUR_WASM);
  if (!reponse) throw new ErreurConnexion("Moteur de calcul absent");
  return reponse.arrayBuffer();
}

// Taille d'un fichier sans le télécharger (requête « HEAD »)
async function tailleFichier(url) {
  try {
    const reponse = await fetch(url, { method: "HEAD", cache: "no-store" });
    return Number(reponse.headers.get("content-length")) || undefined;
  } catch {
    return undefined;
  }
}
