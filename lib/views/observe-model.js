/** @babel */
import { View, h, transaction } from "../etch/view.js";

import ModelObserver from "../models/model-observer.js";

export default class ObserveModel extends View {
  static defaultProps = {
    fetchParams: [],
  };

  constructor(props, children) {
    super(props, children);

    this.state = { data: this.props.initialData ?? null };
    this.modelObserver = new ModelObserver({
      fetchData: this.fetchData,
      didUpdate: this.publishModelData,
      didFail: (error) => this.props.onLoadError?.(error),
    });

    this.initialize();
  }

  didMount() {
    this.mounted = true;
    if (this.props.initialData) {
      this.modelObserver.replaceModelData(this.props.initialData, this.props.model);
      if (this.props.refreshInitialData) this.modelObserver.refreshModelData();
    } else {
      this.modelObserver.setActiveModel(this.props.model);
    }
  }

  didUpdate(prevProps) {
    // A replacement model already starts its first read with the new params.
    // Queuing another would discard that result and repeat the same query.
    if (this.modelObserver.setActiveModel(this.props.model)) return;
    if (
      !this.modelObserver.hasPendingUpdate() &&
      (prevProps.fetchParams.length !== this.props.fetchParams.length ||
        prevProps.fetchParams.some((prevParam, i) => prevParam !== this.props.fetchParams[i]))
    ) {
      this.modelObserver.refreshModelData();
    }
  }

  fetchData = (model) => this.props.fetchData(model, ...this.props.fetchParams);

  replaceModelData(data, model = this.props.model) {
    this.rememberPrevious();
    this.props = { ...this.props, model };
    this.modelObserver.replaceModelData(data, model);
  }

  publishModelData = () => {
    if (this.mounted) {
      const data = this.modelObserver.getActiveModelData();
      const publish = () => {
        if (data !== null && this.props.prepareData) {
          this.props.prepareData(data);
        }
        this.updateState({ data });
      };
      // Buffer adoption and its matching view generation must finish before another paint.
      if (this.props.synchronousUpdates && data !== null) {
        transaction(publish);
      } else {
        publish();
      }
    }
  };

  render() {
    return h("span", { style: { display: "contents" } }, this.props.children(this.state.data));
  }

  willDestroy() {
    this.mounted = false;
    this.modelObserver.destroy();
  }
}
