// @nlpjs/neural ships without types.
declare module '@nlpjs/neural' {
  const neural: {
    NeuralNetwork: new (settings?: Record<string, unknown>) => {
      train(corpus: { input: Record<string, number>; output: Record<string, number> }[]): unknown;
      run(input: Record<string, number>): Record<string, number> | undefined;
    };
  };
  export default neural;
}
