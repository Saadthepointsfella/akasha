export class ImagePipeline {
  process(imageId: string): string { return `image:${imageId}`; }
}
export const imageReceipt = new ImagePipeline().process("hero");
