import { Blossom, Sprig } from './Botanical';
import { LoadingText } from './LoadingText';

export function OpeningStatus() {
  return (
    <div className="opening-scene" role="status" aria-atomic="true">
      <div className="access-sprig">
        <Blossom />
        <Sprig />
      </div>
      <p>
        <LoadingText>Opening HerSpace</LoadingText>
      </p>
    </div>
  );
}
