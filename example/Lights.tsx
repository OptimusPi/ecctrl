export default function Lights() {
  return (
    <>
      <directionalLight
        castShadow
        position={[-350, 650, 420]}
        shadow-mapSize={[2048, 2048]}
        shadow-normalBias={0.055}
        shadow-bias={-0.00018}
        intensity={2.4}
      >
        <orthographicCamera attach="shadow-camera" args={[-550, 550, 550, -550, 20, 1600]} />
      </directionalLight>
      <directionalLight position={[180, 120, -210]} intensity={0.65} color="#b5d0e6" />
      <hemisphereLight intensity={1.45} groundColor="#7f8070" color="#d4e8f4" />
    </>
  );
}
