// The 3D viewer: shows an .obj, .stl, .ply, .dae, .3mf or .gltf/.glb model from the chat, to turn (drag), zoom (scroll) and move
// (right-drag). It uses three.js, served by CrossTalk itself (nothing comes from the internet).

import * as THREE from "/vendor/three/build/three.module.js";
import { OrbitControls } from "/vendor/three/examples/jsm/controls/OrbitControls.js";
import { OBJLoader } from "/vendor/three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "/vendor/three/examples/jsm/loaders/STLLoader.js";
import { GLTFLoader } from "/vendor/three/examples/jsm/loaders/GLTFLoader.js";

// (both sides of each face drawn: models written by hand often have some faces pointing the wrong way)
const plain = () => new THREE.MeshStandardMaterial({ color: 0xc9cdd8, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide });

async function load(url, name) {
  const ext = name.toLowerCase().split(".").pop();
  const res = await fetch(url);
  if (!res.ok) throw new Error("the file isn't there anymore");
  if (ext === "obj") {
    const obj = new OBJLoader().parse(await res.text());
    obj.traverse((o) => {
      if (o.isMesh && (!o.material || o.material.type === "MeshPhongMaterial")) o.material = plain();
    });
    return obj;
  }
  if (ext === "stl") {
    const geometry = new STLLoader().parse(await res.arrayBuffer());
    geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, geometry.hasColors ? new THREE.MeshStandardMaterial({ vertexColors: true }) : plain());
  }
  if (ext === "gltf" || ext === "glb") {
    const data = await res.arrayBuffer();
    const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(data, "", resolve, reject));
    return gltf.scene;
  }
  // (the less common ones are loaded only when they're needed)
  if (ext === "ply") {
    const { PLYLoader } = await import("/vendor/three/examples/jsm/loaders/PLYLoader.js");
    const geometry = new PLYLoader().parse(await res.arrayBuffer());
    const colored = Boolean(geometry.getAttribute("color"));
    if (!geometry.index) return new THREE.Points(geometry, new THREE.PointsMaterial({ size: 2, sizeAttenuation: false, ...(colored ? { vertexColors: true } : { color: 0xc9cdd8 }) })); // (a scan made of points)
    if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, colored ? new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide }) : plain());
  }
  if (ext === "dae") {
    const { ColladaLoader } = await import("/vendor/three/examples/jsm/loaders/ColladaLoader.js");
    const found = new ColladaLoader().parse(await res.text(), "");
    if (!found?.scene) throw new Error("there's no model in it");
    return found.scene;
  }
  if (ext === "3mf") {
    const { ThreeMFLoader } = await import("/vendor/three/examples/jsm/loaders/3MFLoader.js");
    const model = new ThreeMFLoader().parse(await res.arrayBuffer());
    model.rotation.x = -Math.PI / 2; // (3MF, made for 3D printing, has Z pointing up)
    const turned = new THREE.Group();
    turned.add(model);
    return turned;
  }
  throw new Error("CrossTalk can show .obj, .stl, .ply, .dae, .3mf and .gltf models");
}

// Shows the model in `host` until the returned function is called (which frees the graphics card's memory).
export async function showModel(host, url, name) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.replaceChildren(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0f1115);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x30343d, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 2.4);
  sun.position.set(3, 5, 4);
  scene.add(sun);
  const back = new THREE.DirectionalLight(0x8fa2ff, 0.8);
  back.position.set(-4, 2, -3);
  scene.add(back);

  const model = await load(url, name);
  // (centered, resting on the grid, and the camera far enough back to see all of it)
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const span = Math.max(size.x, size.y, size.z) || 1;
  model.position.sub(new THREE.Vector3(center.x, box.min.y, center.z));
  scene.add(model);
  const grid = new THREE.GridHelper(span * 3, 20, 0x3a4152, 0x262c37);
  scene.add(grid);

  const camera = new THREE.PerspectiveCamera(45, 1, span / 1000, span * 100);
  camera.position.set(span * 1.4, span * 1.0, span * 1.8);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, size.y / 2, 0);
  controls.enableDamping = true;
  controls.update();

  const fit = () => {
    const w = host.clientWidth || 800;
    const h = host.clientHeight || 500;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  fit();
  const watch = new ResizeObserver(fit);
  watch.observe(host);
  let running = true;
  renderer.setAnimationLoop(() => {
    if (!running) return;
    controls.update();
    renderer.render(scene, camera);
  });
  return () => {
    running = false;
    watch.disconnect();
    renderer.setAnimationLoop(null);
    controls.dispose();
    scene.traverse((o) => {
      o.geometry?.dispose?.();
      for (const m of [].concat(o.material ?? [])) m.dispose?.();
    });
    renderer.dispose();
    host.replaceChildren();
  };
}
